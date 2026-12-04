/* 로또 6/45 당첨번호 수집·분석기 — 프런트엔드 (빌드 없이 쓰는 순수 JS)
 *
 * 백엔드 계약
 *   GET /api/latest              -> {latest, date}
 *   GET /api/draws?start=&end=   -> {start, end, count, latest, draws:[DRAW], missing:[round]}
 * 한 번에 최대 200회까지 요청할 수 있어서, 화면에서는 100회씩 나눠 동시에 3개까지 요청한다.
 */
(function () {
  "use strict";

  /* ------------------------------------------------------------------
   * 상수와 상태
   * ------------------------------------------------------------------ */
  var CHUNK = 100;
  var MAX_IN_FLIGHT = 3;
  var PAGE_SIZE = 25;
  var HEAT_ROWS = 30;
  var NUMBERS = range(1, 45);
  var BALL_COLORS = ["#FBC400", "#69C8F2", "#FF7272", "#AAAAAA", "#B0D840"];
  var ZONE_LABELS = ["1~10", "11~20", "21~30", "31~40", "41~45"];
  var INK = "#18213a";
  var INK_2 = "#545e76";
  var RULE = "#e0e4ec";
  var DATA = "#3a4b8c";
  var DATA_SOFT = "#9aa6d4";

  var STRATEGIES = {
    hot: { name: "빈도 가중", help: "구간에서 많이 나온 번호일수록 뽑힐 확률을 높여 6개를 고릅니다." },
    cold: { name: "저빈도 가중", help: "적게 나왔거나 마지막 출현 뒤 오래 쉰 번호일수록 뽑힐 확률을 높입니다." },
    balanced: { name: "균형형", help: "홀짝 2:4~4:2, 고저 2:4~4:2, 합계는 구간 합계의 25~75% 분위 안, 연속번호는 최대 1쌍인 조합만 남깁니다." },
    random: { name: "완전 무작위", help: "1~45에서 같은 확률로 6개를 고릅니다. 통계는 쓰지 않습니다." }
  };

  var state = {
    latest: null,
    latestDate: null,
    job: null,
    jobToken: 0,
    busy: false,
    draws: [],
    stats: null,
    range: null,
    charts: {},
    recs: [],
    page: 1,
    query: "",
    retryAction: null
  };

  var el = {};

  /* ------------------------------------------------------------------
   * 작은 도우미
   * ------------------------------------------------------------------ */
  function $(id) { return document.getElementById(id); }

  function range(a, b) {
    var out = [];
    for (var i = a; i <= b; i++) out.push(i);
    return out;
  }

  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

  function esc(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }

  function band(n) { return n <= 10 ? 0 : n <= 20 ? 1 : n <= 30 ? 2 : n <= 40 ? 3 : 4; }
  function ballColor(n) { return BALL_COLORS[band(n)]; }

  function fmtInt(n) { return Number(n || 0).toLocaleString("ko-KR"); }
  function fmtDec(n, d) { return Number(n).toLocaleString("ko-KR", { minimumFractionDigits: d, maximumFractionDigits: d }); }
  function pct(part, whole) { return whole ? (part / whole) * 100 : 0; }

  function fmtMoneyShort(won) {
    won = Number(won) || 0;
    if (won >= 1e8) return fmtDec(won / 1e8, 1) + "억 원";
    if (won >= 1e4) return fmtInt(Math.round(won / 1e4)) + "만 원";
    return fmtInt(won) + "원";
  }

  function ballHTML(n, size) {
    return '<span class="ball ' + (size || "") + " b" + (band(n) + 1) + '">' + n + "</span>";
  }

  function ballsHTML(list, size) {
    return list.map(function (n) { return ballHTML(n, size); }).join("");
  }

  function setText(node, text) { node.textContent = text; }

  /* 암호학적 난수: [0, 1) */
  function rand() {
    var buf = new Uint32Array(1);
    window.crypto.getRandomValues(buf);
    return buf[0] / 4294967296;
  }

  /* ------------------------------------------------------------------
   * 네트워크
   * ------------------------------------------------------------------ */
  function ApiError(message, status) {
    this.message = message;
    this.status = status || 0;
  }
  ApiError.prototype = Object.create(Error.prototype);

  async function fetchJSON(url, opts) {
    opts = opts || {};
    var retries = opts.retries == null ? 2 : opts.retries;
    var timeout = opts.timeout || 45000;
    var lastErr = null;
    for (var attempt = 0; attempt <= retries; attempt++) {
      var ctrl = new AbortController();
      var timer = setTimeout(function () { ctrl.abort(); }, timeout);
      try {
        var res = await fetch(url, { signal: ctrl.signal, headers: { Accept: "application/json" } });
        var body = null;
        try { body = await res.json(); } catch (e) { body = null; }
        if (res.ok && body) return body;
        var msg = (body && body.error) || "서버가 응답하지 않았습니다 (HTTP " + res.status + ").";
        if (res.status >= 400 && res.status < 500) throw new ApiError(msg, res.status);
        lastErr = new ApiError(msg, res.status);
      } catch (e) {
        if (e instanceof ApiError && e.status >= 400 && e.status < 500) throw e;
        if (e && e.name === "AbortError") lastErr = new ApiError("응답 시간이 초과되었습니다.", 0);
        else if (e instanceof ApiError) lastErr = e;
        else lastErr = new ApiError("서버에 연결하지 못했습니다. 인터넷 연결을 확인하세요.", 0);
      } finally {
        clearTimeout(timer);
      }
      if (attempt < retries) await sleep(700 * Math.pow(2, attempt));
    }
    throw lastErr;
  }

  async function runPool(items, limit, worker) {
    var idx = 0;
    async function lane() {
      while (idx < items.length) {
        var item = items[idx++];
        await worker(item);
      }
    }
    var lanes = [];
    for (var i = 0; i < Math.min(limit, items.length); i++) lanes.push(lane());
    await Promise.all(lanes);
  }

  /* ------------------------------------------------------------------
   * 최신 회차와 히어로
   * ------------------------------------------------------------------ */
  async function loadLatest() {
    setText(el.latestInfo, "최신 회차 확인 중");
    try {
      var data = await fetchJSON("/api/latest");
      state.latest = Number(data.latest);
      state.latestDate = data.date || null;
      setText(el.latestInfo, "최신 회차: " + state.latest + "회" + (state.latestDate ? " (" + state.latestDate + ")" : ""));
      el.startInput.max = state.latest;
      el.endInput.max = state.latest;
      el.startInput.value = Math.max(1, state.latest - 99);
      el.endInput.value = state.latest;
      markQuick("100");
      loadHero();
      startCollect();
    } catch (e) {
      setText(el.latestInfo, "최신 회차를 확인하지 못했습니다.");
      setText(el.heroMeta, "최신 회차 정보를 불러오지 못했습니다.");
      showError("최신 회차를 불러오지 못했습니다. " + e.message, loadLatest);
    }
  }

  async function loadHero() {
    var L = state.latest;
    setText(el.heroRound, "제" + L + "회");
    setText(el.heroMeta, (state.latestDate ? state.latestDate + " 추첨" : "") + ", 당첨번호를 불러오는 중입니다.");
    try {
      var data = await fetchJSON("/api/draws?start=" + L + "&end=" + L, { retries: 1 });
      var d = (data.draws || [])[0];
      if (!d) throw new ApiError("no draw", 0);
      renderHero(d);
    } catch (e) {
      setText(el.heroMeta, (state.latestDate ? state.latestDate + " 추첨. " : "") + "당첨번호를 불러오지 못했습니다.");
    }
  }

  function renderHero(d) {
    // #heroBalls는 역할 없는 div라 aria-label이 읽히지 않으므로, 화면에 안 보이는 글자로 보너스를 알린다
    el.heroBalls.innerHTML = '<span class="visually-hidden">당첨번호 </span>' + ballsHTML(d.numbers, "ball-xl") +
      '<span class="hero-plus" aria-hidden="true">+</span><span class="visually-hidden">보너스 </span>' +
      ballHTML(d.bonus, "ball-xl");
    var meta = d.date + " 추첨";
    if (d.first_winners > 0) meta += ", 1등 " + fmtInt(d.first_winners) + "명이 각각 " + fmtMoneyShort(d.first_prize);
    else meta += ", 1등 당첨자 없음";
    setText(el.heroMeta, meta);
  }

  /* ------------------------------------------------------------------
   * 입력 검사
   * ------------------------------------------------------------------ */
  function validateRange() {
    var sRaw = el.startInput.value.trim();
    var eRaw = el.endInput.value.trim();
    el.startInput.removeAttribute("aria-invalid");
    el.endInput.removeAttribute("aria-invalid");
    function fail(msg, fields) {
      fields.forEach(function (f) { f.setAttribute("aria-invalid", "true"); });
      return { ok: false, msg: msg, focus: fields[0] };
    }
    if (!sRaw && !eRaw) return fail("시작 회차와 종료 회차를 입력하세요.", [el.startInput, el.endInput]);
    if (!sRaw) return fail("시작 회차를 입력하세요.", [el.startInput]);
    if (!eRaw) return fail("종료 회차를 입력하세요.", [el.endInput]);
    var s = Number(sRaw), e = Number(eRaw);
    if (!Number.isInteger(s)) return fail("시작 회차는 정수로 입력하세요.", [el.startInput]);
    if (!Number.isInteger(e)) return fail("종료 회차는 정수로 입력하세요.", [el.endInput]);
    var maxR = state.latest || Infinity;
    var limitText = state.latest ? "1회부터 최신 " + state.latest + "회 사이" : "1회 이상";
    if (s < 1 || s > maxR) return fail("시작 회차는 " + limitText + "로 입력하세요.", [el.startInput]);
    if (e < 1 || e > maxR) return fail("종료 회차는 " + limitText + "로 입력하세요.", [el.endInput]);
    if (s > e) return fail("시작 회차가 종료 회차보다 클 수 없습니다.", [el.startInput, el.endInput]);
    return { ok: true, start: s, end: e };
  }

  function showFormMsg(msg) {
    if (!msg) { el.formMsg.hidden = true; el.formMsg.textContent = ""; return; }
    el.formMsg.textContent = msg;
    el.formMsg.hidden = false;
  }

  /* ------------------------------------------------------------------
   * 수집
   * ------------------------------------------------------------------ */
  function makeJob(start, end) {
    var chunks = [];
    for (var s = start; s <= end; s += CHUNK) chunks.push({ s: s, e: Math.min(end, s + CHUNK - 1), done: false });
    return { start: start, end: end, chunks: chunks, map: new Map(), missing: new Set(), status: "idle" };
  }

  function startCollect() {
    var v = validateRange();
    if (!v.ok) {
      showFormMsg(v.msg);
      if (v.focus) v.focus.focus();
      return;
    }
    showFormMsg("");
    state.job = makeJob(v.start, v.end);
    runJob(state.job);
  }

  async function runJob(job) {
    var token = ++state.jobToken;
    job.status = "running";
    hideError();
    hideMissing();
    setBusy(true);
    updateProgress(job);
    var failed = null;
    var pending = job.chunks.filter(function (c) { return !c.done; });

    await runPool(pending, MAX_IN_FLIGHT, async function (c) {
      if (failed && failed.status >= 400 && failed.status < 500) return;
      try {
        // 서버가 요청 1건을 약 22초 안에 끝내므로 재시도는 1번만 (장애 때 오래 기다리지 않게)
        var data = await fetchJSON("/api/draws?start=" + c.s + "&end=" + c.e, { retries: 1 });
        if (token !== state.jobToken) return;
        (data.draws || []).forEach(function (d) {
          if (d && d.round >= job.start && d.round <= job.end) job.map.set(d.round, d);
        });
        (data.missing || []).forEach(function (r) { job.missing.add(Number(r)); });
        c.done = true;
        updateProgress(job);
      } catch (e) {
        if (!failed) failed = e;
      }
    });

    if (token !== state.jobToken) return;
    // setBusy(false)가 진행 문구를 다시 그리므로 상태를 먼저 정한다
    job.status = failed ? "failed" : "done";
    setBusy(false);

    if (failed) {
      var got = job.chunks.some(function (c) { return c.done; });
      var tail = got ? " 받은 회차는 보관했고, 다시 시도하면 남은 구간만 받습니다." : "";
      var prev = state.range && (state.range.start !== job.start || state.range.end !== job.end)
        ? " 아래 결과는 이전 구간(" + state.range.start + "~" + state.range.end + "회) 기준입니다." : "";
      if (failed.status >= 400 && failed.status < 500) {
        showError(failed.message + prev, null);
      } else {
        showError(failed.message + tail + prev, function () { runJob(job); });
      }
      return;
    }
    finishJob(job);
  }

  function finishJob(job) {
    var draws = Array.from(job.map.values())
      .filter(function (d) { return d.round >= job.start && d.round <= job.end; })
      .sort(function (a, b) { return a.round - b.round; });
    var missing = Array.from(job.missing).filter(function (r) { return !job.map.has(r); }).sort(function (a, b) { return a - b; });
    job.missing = new Set(missing);

    if (!draws.length) {
      job.status = "failed";
      updateProgress(job);
      showError("선택한 구간의 당첨번호를 받지 못했습니다. 잠시 뒤 다시 시도하세요.", function () { startCollectFrom(job.start, job.end); });
      return;
    }
    state.draws = draws;
    state.range = { start: job.start, end: job.end };
    state.stats = analyze(draws, job.start, job.end);
    state.recs = [];
    state.page = 1;
    renderAll();
    if (missing.length) showMissing(missing);
  }

  function startCollectFrom(s, e) {
    el.startInput.value = s;
    el.endInput.value = e;
    startCollect();
  }

  function retryMissing() {
    var job = state.job;
    if (!job || !job.missing.size) return;
    var rounds = Array.from(job.missing).sort(function (a, b) { return a - b; });
    job.missing = new Set();
    groupRuns(rounds).forEach(function (r) {
      for (var s = r[0]; s <= r[1]; s += CHUNK) job.chunks.push({ s: s, e: Math.min(r[1], s + CHUNK - 1), done: false });
    });
    runJob(job);
  }

  function groupRuns(sorted) {
    var runs = [];
    sorted.forEach(function (r) {
      var last = runs[runs.length - 1];
      if (last && r === last[1] + 1) last[1] = r;
      else runs.push([r, r]);
    });
    return runs;
  }

  function updateProgress(job) {
    var total = job.end - job.start + 1;
    // 빠진 회차 재시도 조각은 원래 구간과 겹치므로 회차 집합으로 센다
    var covered = new Set();
    job.chunks.forEach(function (c) {
      if (c.done) for (var r = c.s; r <= c.e; r++) covered.add(r);
    });
    var done = Math.min(total, covered.size);
    var p = total ? Math.round((done / total) * 100) : 0;
    el.progressBox.hidden = false;
    el.progressFill.style.width = p + "%";
    el.progressBar.setAttribute("aria-valuenow", String(p));
    // 실패 문구에는 "완료"를 넣지 않는다 (실패를 완료로 오해하지 않게)
    var label = state.busy || job.status === "running" ? " 수집 중"
      : job.status === "failed" ? (done > 0 ? " 받음, 일부 수집 실패" : " 수집 실패")
      : " 완료";
    setText(el.progressText, fmtInt(done) + " / " + fmtInt(total) + " 회차" + label);
  }

  function setBusy(on) {
    state.busy = on;
    el.runBtn.disabled = on;
    el.runBtn.textContent = on ? "수집 중…" : "수집 시작";
    el.form.setAttribute("aria-busy", on ? "true" : "false");
    document.querySelectorAll("[data-quick]").forEach(function (b) { b.disabled = on; });
    el.retryBtn.disabled = on;
    el.missingRetryBtn.disabled = on;
    el.results.classList.toggle("is-stale", on && !el.results.hidden);
    if (!on && state.job) updateProgress(state.job);
  }

  /* ------------------------------------------------------------------
   * 알림
   * ------------------------------------------------------------------ */
  function showError(msg, retry) {
    state.retryAction = retry;
    setText(el.errorText, msg);
    el.retryBtn.hidden = !retry;
    el.errorBox.hidden = false;
    // 좁은 화면에서 오류 상자와 '다시 시도' 버튼이 화면 밖에 남지 않게
    if (el.errorBox.scrollIntoView) el.errorBox.scrollIntoView({ block: "nearest" });
  }

  function hideError() {
    el.errorBox.hidden = true;
    state.retryAction = null;
  }

  function showMissing(list) {
    var shown = list.slice(0, 30).map(function (r) { return r + "회"; }).join(", ");
    var more = list.length > 30 ? " 외 " + (list.length - 30) + "개" : "";
    setText(el.missingText, "다음 " + list.length + "개 회차는 가져오지 못해 분석에서 빠졌습니다: " + shown + more + ". 그래프는 나머지 " + fmtInt(state.draws.length) + "개 회차로 그렸습니다.");
    el.missingBox.hidden = false;
  }

  function hideMissing() { el.missingBox.hidden = true; }

  /* ------------------------------------------------------------------
   * 분석
   * ------------------------------------------------------------------ */
  function quantile(sorted, q) {
    if (!sorted.length) return 0;
    var pos = (sorted.length - 1) * q;
    var lo = Math.floor(pos), hi = Math.ceil(pos);
    return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
  }

  function analyze(draws, start, end) {
    var n = draws.length;
    var freq = new Array(46).fill(0);
    var bonus = new Array(46).fill(0);
    var lastSeen = new Array(46).fill(null);
    var oddDist = new Array(7).fill(0);   // 인덱스 = 홀수 개수
    var lowDist = new Array(7).fill(0);   // 인덱스 = 낮은 번호(1~22) 개수
    var digits = new Array(10).fill(0);
    var zones = new Array(5).fill(0);
    var pairs = new Map();
    var sums = [];
    var consecDraws = 0;

    draws.forEach(function (d) {
      var nums = d.numbers.slice().sort(function (a, b) { return a - b; });
      var odd = 0, low = 0, sum = 0, hasConsec = false;
      nums.forEach(function (x, i) {
        freq[x]++;
        lastSeen[x] = d.round;
        if (x % 2) odd++;
        if (x <= 22) low++;
        sum += x;
        digits[x % 10]++;
        zones[band(x)]++;
        if (i > 0 && x - nums[i - 1] === 1) hasConsec = true;
        for (var j = i + 1; j < nums.length; j++) {
          var key = x * 100 + nums[j];
          pairs.set(key, (pairs.get(key) || 0) + 1);
        }
      });
      bonus[d.bonus]++;
      oddDist[odd]++;
      lowDist[low]++;
      sums.push(sum);
      if (hasConsec) consecDraws++;
    });

    var span = end - start + 1;
    var gaps = new Array(46).fill(0);
    NUMBERS.forEach(function (x) { gaps[x] = lastSeen[x] == null ? span : end - lastSeen[x]; });

    var sortedSums = sums.slice().sort(function (a, b) { return a - b; });
    var withWinners = draws.filter(function (d) { return d.first_winners > 0 && d.first_prize > 0; });
    var avgPrize = withWinners.length
      ? withWinners.reduce(function (a, d) { return a + d.first_prize; }, 0) / withWinners.length : null;

    var pairList = Array.from(pairs.entries())
      .map(function (e) { return { a: Math.floor(e[0] / 100), b: e[0] % 100, count: e[1] }; })
      .sort(function (p, q) { return q.count - p.count || p.a - q.a || p.b - q.b; })
      .slice(0, 10);

    return {
      n: n, start: start, end: end, span: span,
      freq: freq, bonus: bonus, lastSeen: lastSeen, gaps: gaps,
      oddDist: oddDist, lowDist: lowDist, digits: digits, zones: zones,
      pairs: pairList, sums: sums, sortedSums: sortedSums,
      sumAvg: n ? sums.reduce(function (a, b) { return a + b; }, 0) / n : 0,
      sumP25: quantile(sortedSums, 0.25), sumP75: quantile(sortedSums, 0.75),
      consecDraws: consecDraws,
      avgPrize: avgPrize, prizeRounds: withWinners.length
    };
  }

  function extremes(arr) {
    var vals = NUMBERS.map(function (x) { return arr[x]; });
    var max = Math.max.apply(null, vals), min = Math.min.apply(null, vals);
    return {
      max: max, min: min,
      top: NUMBERS.filter(function (x) { return arr[x] === max; }),
      bottom: NUMBERS.filter(function (x) { return arr[x] === min; })
    };
  }

  /* ------------------------------------------------------------------
   * 화면 그리기
   * ------------------------------------------------------------------ */
  function renderAll() {
    el.emptyState.hidden = true;
    el.results.hidden = false;
    el.results.classList.remove("is-stale");
    renderSummary();
    renderCharts();
    renderHeat();
    renderPairs();
    renderTable();
    renderRecs();
    setText(el.copyMsg, "");
    el.csvBtn.disabled = false;
    el.xlsxBtn.disabled = false;
    setText(el.downloadNote, "lotto_" + state.range.start + "-" + state.range.end + " 파일로 저장됩니다.");
  }

  function statHTML(label, valueHTML, note) {
    return '<div class="stat"><dt>' + esc(label) + "</dt><dd>" + valueHTML +
      (note ? '<span class="stat-note">' + esc(note) + "</span>" : "") + "</dd></div>";
  }

  function tieBalls(list, limit) {
    var shown = list.slice(0, limit);
    var more = list.length > limit ? '<span class="stat-note">외 ' + (list.length - limit) + "개</span>" : "";
    return '<span class="stat-balls">' + ballsHTML(shown, "ball-sm") + more + "</span>";
  }

  function renderSummary() {
    var s = state.stats, d = state.draws;
    var first = d[0], last = d[d.length - 1];
    setText(el.periodText, s.start + "회부터 " + s.end + "회까지, " + first.date + " ~ " + last.date + " 추첨분");
    var main = extremes(s.freq);
    var bon = extremes(s.bonus);
    var html = "";
    html += statHTML("분석 회차", '<span class="stat-value">' + fmtInt(s.n) + "회</span>", first.round + "회 ~ " + last.round + "회");
    html += statHTML("가장 많이 나온 번호", tieBalls(main.top, 6), (main.top.length > 1 ? "공동 " + main.top.length + "개, " : "") + "각 " + main.max + "회");
    html += statHTML("가장 적게 나온 번호", tieBalls(main.bottom, 6), (main.bottom.length > 1 ? "공동 " + main.bottom.length + "개, " : "") + "각 " + main.min + "회");
    html += statHTML("평균 번호 합", '<span class="stat-value">' + fmtDec(s.sumAvg, 1) + "</span>",
      "최소 " + s.sortedSums[0] + ", 최대 " + s.sortedSums[s.sortedSums.length - 1]);
    html += statHTML("1등 평균 당첨금", '<span class="stat-value">' + (s.avgPrize == null ? "없음" : fmtMoneyShort(s.avgPrize)) + "</span>",
      s.avgPrize == null ? "구간에 1등 당첨자가 없습니다" : "1등이 나온 " + fmtInt(s.prizeRounds) + "개 회차의 1인당 평균");
    html += statHTML("보너스 최다 번호", tieBalls(bon.top, 6), (bon.top.length > 1 ? "공동 " + bon.top.length + "개, " : "") + "각 " + bon.max + "회");
    el.statCards.innerHTML = html;
  }

  /* ---------- Chart.js ---------- */
  function setupChartDefaults() {
    if (!window.Chart) return;
    var C = window.Chart;
    C.defaults.font.family = getComputedStyle(document.body).fontFamily;
    C.defaults.font.size = 12;
    C.defaults.color = INK_2;
    C.defaults.borderColor = RULE;
    C.defaults.responsive = true;
    C.defaults.maintainAspectRatio = false;
    C.defaults.animation.duration = 350;
    C.defaults.plugins.legend.display = false;
    var tt = C.defaults.plugins.tooltip;
    tt.backgroundColor = INK;
    tt.titleColor = "#fff";
    tt.bodyColor = "#e6e9f2";
    tt.padding = 10;
    tt.cornerRadius = 6;
    tt.boxPadding = 4;
    tt.titleFont = { weight: "700" };
  }

  function makeChart(id, config) {
    if (state.charts[id]) state.charts[id].destroy();
    var canvas = $(id);
    if (!canvas || !window.Chart) return null;
    if (state.draws.length > 300) config.options = Object.assign({ animation: false }, config.options);
    state.charts[id] = new window.Chart(canvas, config);
    return state.charts[id];
  }

  function axes(opts) {
    opts = opts || {};
    return {
      x: Object.assign({ grid: { display: false }, border: { color: RULE }, ticks: { autoSkip: true, maxRotation: 0 } }, opts.x || {}),
      y: Object.assign({ beginAtZero: true, grid: { color: RULE }, border: { display: false }, ticks: { precision: 0 } }, opts.y || {})
    };
  }

  function barStyle(colors) {
    return {
      backgroundColor: colors,
      borderRadius: 4,
      borderSkipped: "start",
      categoryPercentage: 0.86,
      barPercentage: 0.92,
      maxBarThickness: 44
    };
  }

  function renderCharts() {
    if (!window.Chart) {
      showError("그래프 라이브러리를 불러오지 못했습니다. 새로고침해 보세요.", function () { location.reload(); });
      return;
    }
    renderFreqChart();
    renderTopBottom();
    renderZone();
    renderConsecDigits();
    renderOddLow();
    renderSums();
    renderGaps();
    renderPrize();
  }

  function renderFreqChart() {
    var s = state.stats;
    var withBonus = el.bonusToggle.checked;
    var counts = NUMBERS.map(function (x) { return s.freq[x] + (withBonus ? s.bonus[x] : 0); });
    var expected = s.n * (withBonus ? 7 : 6) / 45;
    makeChart("chFreq", {
      type: "bar",
      data: {
        labels: NUMBERS.map(String),
        datasets: [
          Object.assign({ label: withBonus ? "출현 횟수(보너스 포함)" : "출현 횟수", data: counts, order: 2 }, barStyle(NUMBERS.map(ballColor))),
          { type: "line", label: "기대 횟수", data: NUMBERS.map(function () { return expected; }), borderColor: INK, borderWidth: 1.5, pointRadius: 0, pointHoverRadius: 0, order: 1 }
        ]
      },
      options: {
        interaction: { mode: "index", intersect: false },
        scales: axes({ x: { ticks: { autoSkip: false, maxRotation: 0, font: { size: 10 }, callback: function (v, i) { var n = i + 1; return (window.innerWidth < 600 && n % 5 && n !== 1) ? "" : n; } } } }),
        plugins: {
          tooltip: {
            callbacks: {
              title: function (items) { return items[0].label + "번"; },
              label: function (ctx) {
                if (ctx.datasetIndex === 1) return "기대 횟수 " + fmtDec(ctx.parsed.y, 1) + "회";
                return ctx.dataset.label + " " + ctx.parsed.y + "회 (분석 회차의 " + fmtDec(pct(ctx.parsed.y, s.n), 1) + "%)";
              }
            }
          }
        }
      }
    });
  }

  function rankNumbers(desc) {
    var s = state.stats;
    return NUMBERS.slice().sort(function (a, b) {
      return desc ? (s.freq[b] - s.freq[a] || a - b) : (s.freq[a] - s.freq[b] || a - b);
    }).slice(0, 10);
  }

  function hBarChart(id, nums, values, tipLabel) {
    makeChart(id, {
      type: "bar",
      data: {
        labels: nums.map(function (x) { return x + "번"; }),
        datasets: [Object.assign({ label: tipLabel, data: values }, barStyle(nums.map(ballColor)), { maxBarThickness: 18 })]
      },
      options: {
        indexAxis: "y",
        scales: {
          x: { beginAtZero: true, grid: { color: RULE }, border: { display: false }, ticks: { precision: 0 } },
          y: { grid: { display: false }, border: { color: RULE }, ticks: { color: INK, font: { weight: "600" } } }
        },
        plugins: { tooltip: { callbacks: { label: function (ctx) { return tipLabel + " " + ctx.parsed.x + "회"; } } } }
      }
    });
  }

  function renderTopBottom() {
    var s = state.stats;
    var top = rankNumbers(true), bottom = rankNumbers(false);
    hBarChart("chTop", top, top.map(function (x) { return s.freq[x]; }), "출현");
    hBarChart("chBottom", bottom, bottom.map(function (x) { return s.freq[x]; }), "출현");
  }

  function renderZone() {
    var s = state.stats;
    var total = s.zones.reduce(function (a, b) { return a + b; }, 0);
    makeChart("chZone", {
      type: "doughnut",
      data: {
        labels: ZONE_LABELS,
        datasets: [{ data: s.zones, backgroundColor: BALL_COLORS, borderColor: "#fff", borderWidth: 2, hoverOffset: 4 }]
      },
      options: {
        cutout: "58%",
        plugins: {
          legend: {
            display: true, position: window.innerWidth < 600 ? "bottom" : "right",
            labels: {
              color: INK, usePointStyle: true, pointStyle: "circle", padding: 12,
              generateLabels: function (chart) {
                return chart.data.labels.map(function (lab, i) {
                  return {
                    text: lab + "  " + fmtDec(pct(s.zones[i], total), 1) + "%",
                    fillStyle: BALL_COLORS[i], strokeStyle: BALL_COLORS[i], fontColor: INK,
                    pointStyle: "circle", index: i, hidden: !chart.getDataVisibility(i)
                  };
                });
              }
            }
          },
          tooltip: {
            callbacks: {
              label: function (ctx) { return ctx.label + ": " + fmtInt(ctx.parsed) + "개 (" + fmtDec(pct(ctx.parsed, total), 1) + "%)"; }
            }
          }
        }
      }
    });
  }

  function renderConsecDigits() {
    var s = state.stats;
    var p = pct(s.consecDraws, s.n);
    el.consecMeter.innerHTML =
      '<div class="meter-head"><span class="meter-value">' + fmtDec(p, 1) + '%</span>' +
      '<span class="meter-note">연속번호가 들어간 회차 ' + fmtInt(s.consecDraws) + "회 / 전체 " + fmtInt(s.n) + "회</span></div>" +
      '<div class="meter-track" aria-hidden="true"><div class="meter-fill" style="width:' + p.toFixed(1) + '%"></div></div>';
    makeChart("chDigit", {
      type: "bar",
      data: {
        labels: range(0, 9).map(function (d) { return "끝수 " + d; }),
        datasets: [Object.assign({ label: "번호 개수", data: s.digits }, barStyle(DATA))]
      },
      options: {
        scales: axes({ x: { ticks: { autoSkip: false, maxRotation: 0, font: { size: 11 }, callback: function (v, i) { return String(i); } } } }),
        plugins: {
          tooltip: {
            callbacks: {
              label: function (ctx) { return "본번호 " + fmtInt(ctx.parsed.y) + "개 (" + fmtDec(pct(ctx.parsed.y, s.n * 6), 1) + "%)"; }
            }
          }
        }
      }
    });
  }

  function ratioChart(id, dist, firstName, secondName) {
    var s = state.stats;
    var idx = range(0, 6).reverse(); // 6:0 부터 0:6 까지
    makeChart(id, {
      type: "bar",
      data: {
        labels: idx.map(function (k) { return k + ":" + (6 - k); }),
        datasets: [Object.assign({ label: "회차 수", data: idx.map(function (k) { return dist[k]; }) }, barStyle(DATA))]
      },
      options: {
        scales: axes({ x: { title: { display: true, text: firstName + " : " + secondName, color: INK_2 } } }),
        plugins: {
          tooltip: {
            callbacks: {
              title: function (items) { var k = idx[items[0].dataIndex]; return firstName + " " + k + "개, " + secondName + " " + (6 - k) + "개"; },
              label: function (ctx) { return fmtInt(ctx.parsed.y) + "회 (" + fmtDec(pct(ctx.parsed.y, s.n), 1) + "%)"; }
            }
          }
        }
      }
    });
  }

  function renderOddLow() {
    ratioChart("chOddEven", state.stats.oddDist, "홀수", "짝수");
    ratioChart("chLowHigh", state.stats.lowDist, "저(1~22)", "고(23~45)");
  }

  function sumBins(sums) {
    var edges = [21, 80, 100, 120, 140, 160, 180, 200, 256];
    var bins = edges.slice(0, -1).map(function (lo, i) {
      var hi = edges[i + 1] - 1;
      var label = i === 0 ? "79 이하" : i === edges.length - 2 ? "200 이상" : lo + "~" + hi;
      return { lo: lo, hi: hi, label: label, count: 0 };
    });
    sums.forEach(function (v) {
      for (var i = 0; i < bins.length; i++) if (v >= bins[i].lo && v <= bins[i].hi) { bins[i].count++; break; }
    });
    return bins;
  }

  function renderSums() {
    var s = state.stats, d = state.draws;
    var many = d.length > 60;
    makeChart("chSumLine", {
      type: "line",
      data: {
        labels: d.map(function (x) { return x.round; }),
        datasets: [
          { label: "회차별 합계", data: s.sums, borderColor: DATA, backgroundColor: DATA, borderWidth: 2, pointRadius: many ? 0 : 3, pointHoverRadius: 5, pointHitRadius: 8, tension: 0 },
          { label: "이론 평균 138", data: d.map(function () { return 138; }), borderColor: "#b4bacb", borderWidth: 1.5, pointRadius: 0, pointHoverRadius: 0 }
        ]
      },
      options: {
        interaction: { mode: "index", intersect: false },
        scales: axes({ y: { beginAtZero: false, suggestedMin: 60, suggestedMax: 220 }, x: { ticks: { autoSkip: true, maxTicksLimit: 8, maxRotation: 0 } } }),
        plugins: {
          legend: { display: true, position: "top", align: "end", labels: { boxWidth: 14, boxHeight: 2, color: INK } },
          tooltip: { callbacks: { title: function (items) { return items[0].label + "회"; } } }
        }
      }
    });
    var bins = sumBins(s.sums);
    makeChart("chSumHist", {
      type: "bar",
      data: {
        labels: bins.map(function (b) { return b.label; }),
        datasets: [Object.assign({ label: "회차 수", data: bins.map(function (b) { return b.count; }) }, barStyle(DATA), { categoryPercentage: 0.96, barPercentage: 0.96 })]
      },
      options: {
        scales: axes({ x: { ticks: { autoSkip: false, maxRotation: 0, font: { size: 10 } } } }),
        plugins: {
          tooltip: {
            callbacks: {
              title: function (items) { return "합계 " + items[0].label; },
              label: function (ctx) { return fmtInt(ctx.parsed.y) + "회 (" + fmtDec(pct(ctx.parsed.y, s.n), 1) + "%)"; }
            }
          }
        }
      }
    });
  }

  function renderGaps() {
    var s = state.stats;
    makeChart("chGap", {
      type: "bar",
      data: {
        labels: NUMBERS.map(String),
        datasets: [Object.assign({ label: "미출현 회차", data: NUMBERS.map(function (x) { return s.gaps[x]; }) }, barStyle(NUMBERS.map(ballColor)))]
      },
      options: {
        scales: axes({ x: { ticks: { autoSkip: false, maxRotation: 0, font: { size: 10 }, callback: function (v, i) { var n = i + 1; return (window.innerWidth < 600 && n % 5 && n !== 1) ? "" : n; } } } }),
        plugins: {
          tooltip: {
            callbacks: {
              title: function (items) { return items[0].label + "번"; },
              label: function (ctx) {
                var x = ctx.dataIndex + 1;
                if (s.lastSeen[x] == null) return "구간(" + s.span + "회) 안에서 한 번도 안 나옴";
                if (s.gaps[x] === 0) return "종료 회차(" + s.end + "회)에 나옴";
                return s.gaps[x] + "회째 미출현 (마지막 " + s.lastSeen[x] + "회)";
              }
            }
          }
        }
      }
    });
  }

  function renderPrize() {
    var d = state.draws;
    var many = d.length > 60;
    var labels = d.map(function (x) { return x.round; });
    var common = {
      interaction: { mode: "index", intersect: false },
      layout: { padding: { left: 0 } }
    };
    makeChart("chPrize", {
      type: "line",
      data: {
        labels: labels,
        datasets: [{
          label: "1등 1인당 당첨금(억 원)",
          data: d.map(function (x) { return x.first_winners > 0 ? x.first_prize / 1e8 : null; }),
          borderColor: DATA, backgroundColor: DATA, borderWidth: 2, pointRadius: many ? 0 : 3, pointHoverRadius: 5, pointHitRadius: 8, spanGaps: false
        }]
      },
      options: Object.assign({}, common, {
        scales: axes({
          x: { ticks: { maxTicksLimit: 6, maxRotation: 0 } },
          y: { afterFit: function (a) { a.width = 56; }, ticks: { callback: function (v) { return fmtInt(v) + "억"; } } }
        }),
        plugins: {
          tooltip: {
            callbacks: {
              title: function (items) { return items[0].label + "회"; },
              label: function (ctx) {
                var x = d[ctx.dataIndex];
                return x.first_winners > 0 ? "1인당 " + fmtMoneyShort(x.first_prize) : "1등 당첨자 없음";
              }
            }
          }
        }
      })
    });
    makeChart("chWinners", {
      type: "line",
      data: {
        labels: labels,
        datasets: [{
          label: "1등 당첨자 수", data: d.map(function (x) { return x.first_winners; }),
          borderColor: "#7a5bb0", backgroundColor: "#7a5bb0", borderWidth: 2, stepped: false,
          pointRadius: many ? 0 : 3, pointHoverRadius: 5, pointHitRadius: 8
        }]
      },
      options: Object.assign({}, common, {
        scales: axes({
          x: { ticks: { maxTicksLimit: 6, maxRotation: 0 } },
          y: { afterFit: function (a) { a.width = 56; }, ticks: { precision: 0, callback: function (v) { return fmtInt(v) + "명"; } } }
        }),
        plugins: {
          tooltip: {
            callbacks: {
              title: function (items) { return items[0].label + "회"; },
              label: function (ctx) { return "1등 " + fmtInt(ctx.parsed.y) + "명"; }
            }
          }
        }
      })
    });
  }

  /* ---------- 히트맵 ---------- */
  function renderHeat() {
    var rows = state.draws.slice(-HEAT_ROWS).reverse();
    var html = '<div class="heat" aria-hidden="true"><span class="heat-h"></span>';
    NUMBERS.forEach(function (x) {
      html += '<span class="heat-h' + (x === 1 || x % 10 === 0 ? " tick" : "") + '">' + x + "</span>";
    });
    rows.forEach(function (d) {
      var main = new Set(d.numbers);
      html += '<span class="heat-r">' + d.round + "회</span>";
      NUMBERS.forEach(function (x) {
        var cls = main.has(x) ? " hit" : x === d.bonus ? " bonus" : "";
        var style = cls ? ' style="--c:' + ballColor(x) + '"' : "";
        var title = cls ? ' title="' + d.round + "회 " + x + "번" + (cls === " bonus" ? " (보너스)" : "") + '"' : "";
        html += '<span class="heat-c' + cls + '"' + style + title + "></span>";
      });
    });
    html += "</div>";
    html += '<div class="heat-legend"><span><i style="background:#FF7272"></i>본번호 (공 색)</span>' +
      '<span><i style="box-shadow:inset 0 0 0 2px #FF7272"></i>보너스 번호</span>' +
      '<span><i style="background:var(--paper)"></i>안 나옴</span></div>';
    el.heatWrap.innerHTML = html;
    setText(el.heatCaption, "구간의 마지막 " + rows.length + "개 회차입니다. 행은 회차(위가 최신), 열은 번호 1~45입니다. 칠해진 칸은 본번호, 테두리만 있는 칸은 보너스 번호입니다. 좁은 화면에서는 가로로 밀어 보세요.");
  }

  /* ---------- 번호 쌍 표 ---------- */
  function renderPairs() {
    var list = state.stats.pairs;
    if (!list.length) {
      el.pairBody.innerHTML = '<tr><td colspan="3" class="tbl-empty">자료가 없습니다.</td></tr>';
      return;
    }
    el.pairBody.innerHTML = list.map(function (p, i) {
      return "<tr><td>" + (i + 1) + '</td><td><span class="pair-balls">' + ballHTML(p.a, "ball-sm") + ballHTML(p.b, "ball-sm") +
        '</span></td><td class="num">' + p.count + "회</td></tr>";
    }).join("");
  }

  /* ---------- 당첨번호 표 ---------- */
  function filteredDraws() {
    var q = state.query;
    var list = state.draws.slice().reverse();
    if (!q) return list;
    return list.filter(function (d) { return String(d.round).indexOf(q) !== -1; });
  }

  function renderTable() {
    var list = filteredDraws();
    var pages = Math.max(1, Math.ceil(list.length / PAGE_SIZE));
    if (state.page > pages) state.page = pages;
    var rows = list.slice((state.page - 1) * PAGE_SIZE, state.page * PAGE_SIZE);
    if (!rows.length) {
      el.drawBody.innerHTML = '<tr><td colspan="6" class="tbl-empty">' +
        (state.query ? "‘" + esc(state.query) + "’에 해당하는 회차가 이 구간에 없습니다." : "자료가 없습니다.") + "</td></tr>";
    } else {
      el.drawBody.innerHTML = rows.map(function (d) {
        return "<tr><td><strong>" + d.round + "회</strong></td><td>" + esc(d.date) + '</td><td><span class="balls" aria-label="' +
          d.numbers.join(", ") + '">' + ballsHTML(d.numbers, "ball-sm") + "</span></td><td>" + ballHTML(d.bonus, "ball-sm") +
          '</td><td class="num">' + fmtInt(d.first_winners) + '명</td><td class="num">' +
          (d.first_winners > 0 ? fmtInt(d.first_prize) + "원" : "당첨자 없음") + "</td></tr>";
      }).join("");
    }
    renderPager(pages, list.length);
  }

  function pageList(cur, total) {
    if (total <= 7) return range(1, total);
    var set = [1, total, cur - 1, cur, cur + 1].filter(function (p) { return p >= 1 && p <= total; });
    if (cur <= 3) set.push(2, 3, 4);
    if (cur >= total - 2) set.push(total - 1, total - 2, total - 3);
    set = Array.from(new Set(set)).sort(function (a, b) { return a - b; });
    var out = [];
    set.forEach(function (p, i) {
      if (i && p - set[i - 1] > 1) out.push(null);
      out.push(p);
    });
    return out;
  }

  function renderPager(pages, count) {
    if (pages <= 1) {
      el.pager.innerHTML = count ? '<span class="pager-gap">' + fmtInt(count) + "개 회차</span>" : "";
      return;
    }
    var cur = state.page;
    var html = '<button type="button" data-page="' + (cur - 1) + '"' + (cur === 1 ? " disabled" : "") + ' aria-label="이전 페이지">이전</button>';
    pageList(cur, pages).forEach(function (p) {
      if (p === null) html += '<span class="pager-gap" aria-hidden="true">…</span>';
      else html += '<button type="button" data-page="' + p + '"' + (p === cur ? ' aria-current="page"' : "") + ' aria-label="' + p + '페이지">' + p + "</button>";
    });
    html += '<button type="button" data-page="' + (cur + 1) + '"' + (cur === pages ? " disabled" : "") + ' aria-label="다음 페이지">다음</button>';
    el.pager.innerHTML = html;
  }

  /* ------------------------------------------------------------------
   * 추천 번호
   * ------------------------------------------------------------------ */
  function weightedPick(weights, count) {
    // weights: 길이 46 배열(0번 미사용). 비복원 가중 추출.
    var pool = NUMBERS.slice();
    var w = pool.map(function (x) { return Math.max(0.0001, weights[x]); });
    var picked = [];
    while (picked.length < count && pool.length) {
      var total = w.reduce(function (a, b) { return a + b; }, 0);
      var r = rand() * total, acc = 0, idx = pool.length - 1;
      for (var i = 0; i < pool.length; i++) {
        acc += w[i];
        if (r < acc) { idx = i; break; }
      }
      picked.push(pool[idx]);
      pool.splice(idx, 1);
      w.splice(idx, 1);
    }
    return picked.sort(function (a, b) { return a - b; });
  }

  function uniformPick() {
    var flat = new Array(46).fill(1);
    return weightedPick(flat, 6);
  }

  function describeSet(nums) {
    var odd = nums.filter(function (x) { return x % 2; }).length;
    var low = nums.filter(function (x) { return x <= 22; }).length;
    var sum = nums.reduce(function (a, b) { return a + b; }, 0);
    var consec = 0;
    for (var i = 1; i < nums.length; i++) if (nums[i] - nums[i - 1] === 1) consec++;
    return { odd: odd, low: low, sum: sum, consec: consec };
  }

  function balancedOk(info, lo, hi) {
    return info.odd >= 2 && info.odd <= 4 && info.low >= 2 && info.low <= 4 &&
      info.sum >= lo && info.sum <= hi && info.consec <= 1;
  }

  var BALANCED_TRIES = 3000;

  function pickBalanced(s) {
    var lo = Math.floor(s.sumP25), hi = Math.ceil(s.sumP75);
    // 구간이 짧아 분위 폭이 너무 좁으면 최소 폭을 확보한다
    if (hi - lo < 10) { var mid = (lo + hi) / 2; lo = Math.floor(mid - 5); hi = Math.ceil(mid + 5); }
    // 1회차 구간처럼 합계 기준이 극단적이면 홀짝·고저 조건과 함께 맞출 수 없다.
    // 한 번 실패한 기준(lo~hi)은 통계 객체에 기억해 두고 다음 세트부터 바로 완화 단계로 간다.
    var key = lo + "~" + hi;
    s._balancedInfeasible = s._balancedInfeasible || {};
    if (!s._balancedInfeasible[key]) {
      for (var t = 0; t < BALANCED_TRIES; t++) {
        var nums = uniformPick();
        if (balancedOk(describeSet(nums), lo, hi)) return { nums: nums, lo: lo, hi: hi, relaxed: false };
      }
      s._balancedInfeasible[key] = true;
    }
    for (var u = 0; u < 20000; u++) {
      var n2 = uniformPick();
      var i2 = describeSet(n2);
      if (i2.odd >= 2 && i2.odd <= 4 && i2.low >= 2 && i2.low <= 4 && i2.consec <= 1) return { nums: n2, lo: lo, hi: hi, relaxed: true };
    }
    return { nums: uniformPick(), lo: lo, hi: hi, relaxed: true };
  }

  function strategyWeights(kind, s) {
    var w = new Array(46).fill(0);
    if (kind === "hot") {
      NUMBERS.forEach(function (x) { w[x] = s.freq[x] + 1; });
    } else {
      var maxF = Math.max.apply(null, NUMBERS.map(function (x) { return s.freq[x]; }));
      var meanGap = NUMBERS.reduce(function (a, x) { return a + s.gaps[x]; }, 0) / 45 || 1;
      NUMBERS.forEach(function (x) { w[x] = (maxF - s.freq[x] + 1) * (1 + s.gaps[x] / meanGap); });
    }
    return w;
  }

  function generateOne(kind, s) {
    var nums, why;
    if (kind === "random" || !s) {
      nums = uniformPick();
      why = "1~45 균등 추첨, 합계 " + describeSet(nums).sum;
    } else if (kind === "balanced") {
      var b = pickBalanced(s);
      nums = b.nums;
      var i = describeSet(nums);
      why = "홀짝 " + i.odd + ":" + (6 - i.odd) + ", 고저 " + i.low + ":" + (6 - i.low) + ", 합계 " + i.sum +
        (b.relaxed ? " (합계 조건은 완화)" : " (기준 " + b.lo + "~" + b.hi + ")") + ", 연속 " + i.consec + "쌍";
    } else {
      nums = weightedPick(strategyWeights(kind, s), 6);
      var avgF = nums.reduce(function (a, x) { return a + s.freq[x]; }, 0) / 6;
      var meanF = s.n * 6 / 45;
      if (kind === "hot") {
        why = "6개 평균 " + fmtDec(avgF, 1) + "회 출현 (번호당 평균 " + fmtDec(meanF, 1) + "회)";
      } else {
        var avgG = nums.reduce(function (a, x) { return a + s.gaps[x]; }, 0) / 6;
        why = "6개 평균 " + fmtDec(avgF, 1) + "회 출현 (번호당 평균 " + fmtDec(meanF, 1) + "회), 평균 " + fmtDec(avgG, 1) + "회째 미출현";
      }
    }
    return { nums: nums, why: why, strategy: kind };
  }

  function generateRecs() {
    var kind = el.strategySelect.value;
    var count = Math.min(10, Math.max(1, Number(el.setCount.value) || 5));
    if (!state.stats && kind !== "random") {
      setText(el.copyMsg, "먼저 회차를 수집하세요. 완전 무작위는 바로 만들 수 있습니다.");
      return;
    }
    var seen = new Set(), out = [], guard = 0;
    while (out.length < count && guard++ < 200) {
      var r = generateOne(kind, state.stats);
      var key = r.nums.join("-");
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(r);
    }
    state.recs = out;
    setText(el.copyMsg, "");
    renderRecs();
  }

  function recText(r) { return r.nums.join(", "); }

  function renderRecs() {
    if (!state.recs.length) {
      el.recoList.innerHTML = "";
      el.copyBtn.disabled = true;
      return;
    }
    el.recoList.innerHTML = state.recs.map(function (r, i) {
      return '<li class="reco-item"><span class="reco-idx">' + String.fromCharCode(65 + i) + '</span>' +
        '<span class="reco-balls" aria-label="' + recText(r) + '">' + ballsHTML(r.nums) + "</span>" +
        '<span class="reco-why">' + esc(STRATEGIES[r.strategy].name + ": " + r.why) + "</span>" +
        '<button type="button" class="btn btn-line reco-copy" data-copy="' + i + '" aria-label="' + String.fromCharCode(65 + i) + ' 세트 복사">복사</button></li>';
    }).join("");
    el.copyBtn.disabled = false;
  }

  async function copyText(text, okMsg) {
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(text);
      } else {
        var ta = document.createElement("textarea");
        ta.value = text;
        ta.setAttribute("readonly", "");
        ta.style.position = "fixed";
        ta.style.opacity = "0";
        document.body.appendChild(ta);
        ta.select();
        var copied = document.execCommand("copy");
        ta.remove();
        if (!copied) throw new Error("copy failed");
      }
      setText(el.copyMsg, okMsg);
    } catch (e) {
      setText(el.copyMsg, "복사하지 못했습니다. 번호를 직접 선택해 복사하세요.");
    }
  }

  /* ------------------------------------------------------------------
   * 내려받기
   * ------------------------------------------------------------------ */
  var DRAW_HEADERS = ["회차", "추첨일", "번호1", "번호2", "번호3", "번호4", "번호5", "번호6", "보너스",
    "1등당첨자수", "1등1인당당첨금", "1등총당첨금", "2등당첨자수", "2등1인당당첨금",
    "3등당첨자수", "3등1인당당첨금", "4등당첨자수", "5등당첨자수", "총판매액"];

  function drawRow(d) {
    return [d.round, d.date].concat(d.numbers).concat([
      d.bonus, d.first_winners, d.first_prize, d.first_total, d.second_winners, d.second_prize,
      d.third_winners, d.third_prize, d.fourth_winners, d.fifth_winners, d.sales
    ]).map(function (v) { return v == null ? "" : v; });
  }

  function csvCell(v) {
    var s = String(v);
    return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  }

  function fileBase() { return "lotto_" + state.range.start + "-" + state.range.end; }

  function downloadBlob(blob, name) {
    var url = URL.createObjectURL(blob);
    var a = document.createElement("a");
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 2000);
  }

  function downloadCSV() {
    if (!state.draws.length) return;
    var lines = [DRAW_HEADERS.join(",")].concat(state.draws.map(function (d) { return drawRow(d).map(csvCell).join(","); }));
    var blob = new Blob(["\uFEFF" + lines.join("\r\n") + "\r\n"], { type: "text/csv;charset=utf-8" });
    downloadBlob(blob, fileBase() + ".csv");
  }

  function statsRows() {
    var s = state.stats;
    return NUMBERS.map(function (x) {
      return [x, s.freq[x], s.freq[x] + s.bonus[x], Math.round(pct(s.freq[x], s.n) * 100) / 100,
        s.lastSeen[x] == null ? "" : s.lastSeen[x], s.gaps[x]];
    });
  }

  function recRows() {
    if (!state.recs.length) return [["세트", "방식", "번호1", "번호2", "번호3", "번호4", "번호5", "번호6", "설명"], ["", "", "", "", "", "", "", "", "생성한 추천 번호가 없습니다"]];
    return [["세트", "방식", "번호1", "번호2", "번호3", "번호4", "번호5", "번호6", "설명"]].concat(state.recs.map(function (r, i) {
      return [String.fromCharCode(65 + i), STRATEGIES[r.strategy].name].concat(r.nums).concat([r.why]);
    }));
  }

  function sheet(rows, widths) {
    var ws = window.XLSX.utils.aoa_to_sheet(rows);
    ws["!cols"] = widths.map(function (w) { return { wch: w }; });
    return ws;
  }

  function downloadXLSX() {
    if (!state.draws.length) return;
    if (!window.XLSX) {
      showError("엑셀 라이브러리를 아직 불러오지 못했습니다. 잠시 뒤 다시 누르세요.", null);
      return;
    }
    var X = window.XLSX;
    var wb = X.utils.book_new();
    var drawRows = [DRAW_HEADERS].concat(state.draws.map(drawRow));
    X.utils.book_append_sheet(wb, sheet(drawRows, [7, 12, 6, 6, 6, 6, 6, 6, 7, 11, 16, 17, 11, 15, 11, 14, 11, 11, 17]), "당첨번호");
    X.utils.book_append_sheet(wb, sheet([["번호", "출현횟수", "보너스포함횟수", "출현비율%", "마지막출현회차", "미출현회차"]].concat(statsRows()), [6, 10, 15, 11, 15, 11]), "번호별통계");
    X.utils.book_append_sheet(wb, sheet(recRows(), [6, 12, 7, 7, 7, 7, 7, 7, 60]), "추천번호");
    X.writeFile(wb, fileBase() + ".xlsx", { compression: true });
  }

  /* ------------------------------------------------------------------
   * 이벤트
   * ------------------------------------------------------------------ */
  function markQuick(key) {
    document.querySelectorAll("[data-quick]").forEach(function (b) {
      b.setAttribute("aria-pressed", b.getAttribute("data-quick") === key ? "true" : "false");
    });
  }

  function onQuick(e) {
    var key = e.currentTarget.getAttribute("data-quick");
    if (!state.latest) {
      showFormMsg("최신 회차를 아직 모릅니다. 시작·종료 회차를 직접 입력하세요.");
      return;
    }
    var L = state.latest;
    el.startInput.value = key === "all" ? 1 : Math.max(1, L - Number(key) + 1);
    el.endInput.value = L;
    markQuick(key);
    startCollect();
  }

  function bindEvents() {
    el.form.addEventListener("submit", function (e) {
      e.preventDefault();
      if (!state.busy) startCollect();
    });
    [el.startInput, el.endInput].forEach(function (inp) {
      inp.addEventListener("input", function () {
        markQuick(null);
        inp.removeAttribute("aria-invalid");
        showFormMsg("");
      });
    });
    document.querySelectorAll("[data-quick]").forEach(function (b) { b.addEventListener("click", onQuick); });
    el.retryBtn.addEventListener("click", function () {
      var fn = state.retryAction;
      hideError();
      if (fn) fn();
    });
    el.missingRetryBtn.addEventListener("click", retryMissing);
    el.bonusToggle.addEventListener("change", function () { if (state.stats) renderFreqChart(); });
    el.tableSearch.addEventListener("input", function () {
      state.query = el.tableSearch.value.replace(/\D/g, "");
      state.page = 1;
      if (state.draws.length) renderTable();
    });
    el.pager.addEventListener("click", function (e) {
      var b = e.target.closest("button[data-page]");
      if (!b || b.disabled) return;
      state.page = Number(b.getAttribute("data-page"));
      renderTable();
    });
    el.strategySelect.addEventListener("change", updateStrategyHelp);
    el.recoBtn.addEventListener("click", generateRecs);
    el.copyBtn.addEventListener("click", function () {
      var text = state.recs.map(function (r, i) { return String.fromCharCode(65 + i) + ") " + recText(r); }).join("\n");
      copyText(text, state.recs.length + "세트를 복사했습니다.");
    });
    el.recoList.addEventListener("click", function (e) {
      var b = e.target.closest("button[data-copy]");
      if (!b) return;
      var r = state.recs[Number(b.getAttribute("data-copy"))];
      if (r) copyText(recText(r), String.fromCharCode(65 + Number(b.getAttribute("data-copy"))) + " 세트(" + recText(r) + ")를 복사했습니다.");
    });
    el.csvBtn.addEventListener("click", downloadCSV);
    el.xlsxBtn.addEventListener("click", downloadXLSX);

    var resizeTimer = null;
    var wasNarrow = window.innerWidth < 600;
    window.addEventListener("resize", function () {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(function () {
        var narrow = window.innerWidth < 600;
        if (narrow !== wasNarrow) { wasNarrow = narrow; if (state.stats) { renderFreqChart(); renderGaps(); } }
        if (state.charts.chZone) {
          state.charts.chZone.options.plugins.legend.position = narrow ? "bottom" : "right";
          state.charts.chZone.update("none");
        }
      }, 200);
    });
  }

  function updateStrategyHelp() {
    setText(el.strategyHelp, STRATEGIES[el.strategySelect.value].help);
  }

  function cacheElements() {
    ["rangeForm", "startInput", "endInput", "runBtn", "formMsg", "latestInfo", "progressBox", "progressBar", "progressFill",
      "progressText", "csvBtn", "xlsxBtn", "downloadNote", "errorBox", "errorText", "retryBtn", "missingBox", "missingText",
      "missingRetryBtn", "emptyState", "results", "periodText", "statCards", "bonusToggle", "consecMeter", "pairBody",
      "heatWrap", "heatCaption", "strategySelect", "setCount", "recoBtn", "copyBtn", "strategyHelp", "recoList", "copyMsg",
      "tableSearch", "drawBody", "pager", "heroRound", "heroMeta", "heroBalls"].forEach(function (id) { el[id] = $(id); });
    el.form = el.rangeForm;
  }

  function init() {
    cacheElements();
    setupChartDefaults();
    bindEvents();
    updateStrategyHelp();
    loadLatest();
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();
})();
