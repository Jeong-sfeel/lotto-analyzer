"""동행복권 로또 6/45 당첨번호 수집 클라이언트 (표준 라이브러리만 사용).

데이터 출처 (2026-12 확인):
  - 회차별 당첨번호 JSON:
      GET https://www.dhlottery.co.kr/lt645/selectPstLt645InfoNew.do?srchDir=center&srchLtEpsd=N
      -> {"data": {"list": [...]}}  N+4 .. N-5 (최대 10회차, 양 끝은 잘려서 항상 10개를 채움)
  - 최신 회차: https://www.dhlottery.co.kr/lt645/result HTML 안의 <input id="opt_val" value="1252">
  - 옛 API (common.do?method=getLottoNumber)는 홈으로 302 리다이렉트되어 더 이상 쓸 수 없음.
"""
from __future__ import annotations

import http.client
import json
import re
import threading
import time
import urllib.error
import urllib.request
from collections import OrderedDict
from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, timedelta, timezone

BASE = "https://www.dhlottery.co.kr"
WINDOW_URL = BASE + "/lt645/selectPstLt645InfoNew.do?srchDir=center&srchLtEpsd={center}"
RESULT_URL = BASE + "/lt645/result"
USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)
HEADERS = {
    "User-Agent": USER_AGENT,
    "Referer": RESULT_URL,
    "Accept": "application/json, text/javascript, */*; q=0.01",
    "Accept-Language": "ko-KR,ko;q=0.9",
    "X-Requested-With": "XMLHttpRequest",
}

KST = timezone(timedelta(hours=9))
FIRST_DRAW_DATE = date(2002, 12, 7)  # 1회 추첨일 (토요일)

TIMEOUT = 6           # 초, 요청 1건 (남은 시간이 더 짧으면 그만큼만)
RETRIES = 2           # 실패 시 재시도 횟수 (총 3번 시도)
BACKOFF = 0.6         # 초, 재시도 대기 = BACKOFF * 2**(시도-1)
REQUEST_BUDGET = 22   # 초, API 요청 1건 전체 제한 (프런트 45초 중단, Vercel 60초 제한보다 짧게)
MIN_ATTEMPT = 1.0     # 초, 남은 시간이 이보다 짧으면 새 호출을 시작하지 않음
MAX_WORKERS = 8
WINDOW_HALF_BELOW = 5  # center N -> N-5 .. N+4
WINDOW_HALF_ABOVE = 4
WINDOW_STEP = 10
MAX_GAP_CALLS = 20

LATEST_TTL = 300          # 최신 회차 캐시 (초)
WINDOW_TTL_FULL = 6 * 3600
WINDOW_TTL_PARTIAL = 300
CACHE_MAX = 512

_sleep = time.sleep  # 테스트에서 바꿔치기
_now = time.monotonic


def new_deadline(budget: float | None = None) -> float:
    """지금부터 budget초 뒤의 마감 시각 (기본 REQUEST_BUDGET)."""
    return _now() + (REQUEST_BUDGET if budget is None else budget)


def _remaining(deadline: float | None) -> float:
    return float("inf") if deadline is None else deadline - _now()


class UpstreamError(Exception):
    """동행복권 서버 응답을 받지 못했거나 형식이 예상과 다름."""


# --------------------------------------------------------------------------- HTTP

def _http_get(url: str, timeout: float | None = None) -> bytes:
    if timeout is None:
        timeout = TIMEOUT
    req = urllib.request.Request(url, headers=HEADERS)
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return resp.read()


# --------------------------------------------------------------------------- cache

class _TTLCache:
    def __init__(self, maxsize: int = CACHE_MAX):
        self._data: "OrderedDict[object, tuple[float, object]]" = OrderedDict()
        self._lock = threading.Lock()
        self.maxsize = maxsize

    def get(self, key):
        with self._lock:
            item = self._data.get(key)
            if item is None:
                return None
            expires, value = item
            if expires < time.monotonic():
                del self._data[key]
                return None
            self._data.move_to_end(key)
            return value

    def set(self, key, value, ttl: float):
        with self._lock:
            self._data[key] = (time.monotonic() + ttl, value)
            self._data.move_to_end(key)
            while len(self._data) > self.maxsize:
                self._data.popitem(last=False)

    def clear(self):
        with self._lock:
            self._data.clear()


_window_cache = _TTLCache()
_latest_cache = _TTLCache(maxsize=4)


def clear_cache() -> None:
    _window_cache.clear()
    _latest_cache.clear()


# --------------------------------------------------------------------------- windows

def _fetch_window_once(center: int, timeout: float) -> list:
    """한 번 호출. 빈 리스트는 정상 응답(해당 회차 없음), 실패는 UpstreamError."""
    url = WINDOW_URL.format(center=int(center))
    try:
        body = _http_get(url, timeout)
    except (urllib.error.URLError, http.client.HTTPException, OSError, ValueError) as exc:
        raise UpstreamError(f"window {center}: {exc!r}") from exc
    try:
        payload = json.loads(body.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        # 302로 홈페이지 HTML이 오거나 점검 페이지인 경우
        raise UpstreamError(f"window {center}: JSON이 아닌 응답") from exc
    data = payload.get("data") if isinstance(payload, dict) else None
    items = data.get("list") if isinstance(data, dict) else None
    if not isinstance(items, list):
        raise UpstreamError(f"window {center}: data.list 없음")
    return items


def fetch_window(center: int, use_cache: bool = True, retries: int | None = None,
                 deadline: float | None = None) -> list:
    """center 회차 주변(center-5..center+4, 끝에서는 잘림) 원본 항목 리스트.

    실패하면 retries번 재시도(지수 백오프) 후 UpstreamError. 실패는 캐시하지 않는다.
    deadline(time.monotonic 기준)이 주어지면 그 안에서만 호출·재시도한다.
    """
    center = int(center)
    if retries is None:
        retries = RETRIES
    if use_cache:
        cached = _window_cache.get(center)
        if cached is not None:
            return cached
    last_exc: Exception | None = None
    for attempt in range(retries + 1):
        if attempt:
            wait = BACKOFF * (2 ** (attempt - 1))
            if _remaining(deadline) < wait + MIN_ATTEMPT:
                break
            _sleep(wait)
        left = _remaining(deadline)
        if left < MIN_ATTEMPT:
            last_exc = last_exc or UpstreamError(f"window {center}: 시간 제한 초과")
            break
        try:
            items = _fetch_window_once(center, min(TIMEOUT, left))
        except UpstreamError as exc:
            last_exc = exc
            continue
        ttl = WINDOW_TTL_FULL if len(items) >= WINDOW_STEP else WINDOW_TTL_PARTIAL
        _window_cache.set(center, items, ttl)
        return items
    raise UpstreamError(str(last_exc))


# --------------------------------------------------------------------------- normalize

def _int(value, default=0) -> int:
    try:
        return int(value)
    except (TypeError, ValueError):
        try:
            return int(float(value))
        except (TypeError, ValueError):
            return default


def _fmt_date(ymd) -> str:
    s = re.sub(r"\D", "", str(ymd or ""))
    if len(s) == 8:
        return f"{s[0:4]}-{s[4:6]}-{s[6:8]}"
    return str(ymd or "")


def normalize(raw: dict) -> dict:
    """동행복권 원본 항목 -> API DRAW 딕셔너리."""
    numbers = sorted(_int(raw.get(f"tm{i}WnNo")) for i in range(1, 7))
    first_winners = _int(raw.get("rnk1WnNope"))
    first_prize = _int(raw.get("rnk1WnAmt"))
    first_total = _int(raw.get("rnk1SumWnAmt"))
    if first_total == 0 and first_winners > 0:
        # 초기 회차(약 293회 이전)는 rnk*SumWnAmt가 0으로 내려온다 -> 인원 x 1인당 금액
        first_total = first_winners * first_prize
    return {
        "round": _int(raw.get("ltEpsd")),
        "date": _fmt_date(raw.get("ltRflYmd")),
        "numbers": numbers,
        "bonus": _int(raw.get("bnsWnNo")),
        "first_winners": first_winners,
        "first_prize": first_prize,
        "first_total": first_total,
        "second_winners": _int(raw.get("rnk2WnNope")),
        "second_prize": _int(raw.get("rnk2WnAmt")),
        "third_winners": _int(raw.get("rnk3WnNope")),
        "third_prize": _int(raw.get("rnk3WnAmt")),
        "fourth_winners": _int(raw.get("rnk4WnNope")),
        "fifth_winners": _int(raw.get("rnk5WnNope")),
        "total_winners": _int(raw.get("sumWnNope")),
        "sales": _int(raw.get("rlvtEpsdSumNtslAmt")),
    }


def _valid_draw(d: dict) -> bool:
    nums = d["numbers"]
    return (
        d["round"] >= 1
        and len(set(nums)) == 6
        and all(1 <= n <= 45 for n in nums)
        and 1 <= d["bonus"] <= 45
    )


# --------------------------------------------------------------------------- latest

def _estimate_latest(now: datetime | None = None) -> int:
    """날짜로 최신 회차 추정 (1회 = 2002-12-07, 매주 토요일 20:45 KST 추첨)."""
    now = (now or datetime.now(KST)).astimezone(KST)
    days = (now.date() - FIRST_DRAW_DATE).days
    est = days // 7 + 1
    if now.weekday() == 5 and (now.hour, now.minute) < (20, 45):
        est -= 1  # 오늘 추첨 전
    return max(est, 1)


def _latest_by_probing(estimate: int, deadline: float | None = None) -> int:
    """center 호출로 실제 최신 회차를 확인. 빈 응답이면 추정치가 너무 큼."""
    c = max(int(estimate), 1)
    for _ in range(60):
        items = fetch_window(c, use_cache=False, deadline=deadline)
        if not items:
            if c == 1:
                raise UpstreamError("회차 데이터를 찾을 수 없음")
            c = max(c - WINDOW_HALF_BELOW, 1)
            continue
        top = max(_int(it.get("ltEpsd")) for it in items)
        if top < c + WINDOW_HALF_ABOVE:
            return top
        c = top + WINDOW_HALF_BELOW  # 더 위에 회차가 있을 수 있음
    raise UpstreamError("최신 회차 확인 실패")


def _parse_latest_html(html: str) -> int | None:
    m = re.search(r'id=["\']opt_val["\'][^>]*value=["\'](\d+)["\']', html) or re.search(
        r'value=["\'](\d+)["\'][^>]*id=["\']opt_val["\']', html
    )
    if m:
        return int(m.group(1))
    opts = [int(v) for v in re.findall(r'<option[^>]*value=["\'](\d+)["\']', html)]
    opts = [v for v in opts if 1 <= v <= 100000]
    return max(opts) if opts else None


def get_latest(deadline: float | None = None) -> tuple[int, str]:
    """(최신 회차, 'YYYY-MM-DD' 추첨일). 5분간 프로세스 내 캐시.

    deadline이 없으면 지금부터 REQUEST_BUDGET초를 쓴다. 시간을 넘기면 UpstreamError.
    """
    cached = _latest_cache.get("latest")
    if cached is not None:
        return cached
    if deadline is None:
        deadline = new_deadline()

    latest = None
    try:
        left = _remaining(deadline)
        if left < MIN_ATTEMPT:
            raise UpstreamError("최신 회차: 시간 제한 초과")
        html = _http_get(RESULT_URL, min(TIMEOUT, left)).decode("utf-8", "replace")
        latest = _parse_latest_html(html)
    except (urllib.error.URLError, http.client.HTTPException, OSError, ValueError):
        latest = None

    items = None
    if latest:
        try:
            items = fetch_window(latest, use_cache=False, deadline=deadline)
        except UpstreamError:
            items = None
        # HTML 값과 실제 데이터가 어긋나면(예: 추첨 직후) 확인 호출로 보정
        if items is not None:
            top = max((_int(it.get("ltEpsd")) for it in items), default=0)
            if top != latest:
                latest = None
    if not latest:
        latest = _latest_by_probing(_estimate_latest(), deadline)
        items = fetch_window(latest, use_cache=False, deadline=deadline)

    if items is None:
        items = fetch_window(latest, use_cache=False, deadline=deadline)
    by_round = {_int(it.get("ltEpsd")): it for it in items}
    raw = by_round.get(latest)
    draw_date = _fmt_date(raw.get("ltRflYmd")) if raw else ""
    result = (int(latest), draw_date)
    _latest_cache.set("latest", result, LATEST_TTL)
    return result


# --------------------------------------------------------------------------- range

def plan_centers(start: int, end: int, latest: int) -> list[int]:
    """[start, end]를 덮는 center 목록: c = end, end-10, end-20, ... ([1, latest]로 제한)."""
    centers: list[int] = []
    c = end
    while True:
        cc = min(max(c, 1), latest)
        if cc not in centers:
            centers.append(cc)
        if c - WINDOW_HALF_BELOW <= start:
            break
        c -= WINDOW_STEP
    return centers


def _run_parallel(centers: list[int], use_cache: bool, retries: int,
                  deadline: float | None = None):
    """center 목록을 병렬 호출. (원본 항목 리스트, 실패한 center 목록).

    대기열에 남은 호출도 시작할 때 deadline을 확인하므로 전체 시간이 deadline을 크게 넘지 않는다.
    """
    items: list = []
    failed: list[int] = []
    if not centers:
        return items, failed
    workers = min(MAX_WORKERS, len(centers))
    with ThreadPoolExecutor(max_workers=workers) as pool:
        futures = {
            c: pool.submit(fetch_window, c, use_cache, retries, deadline) for c in centers
        }
        for c, fut in futures.items():
            try:
                items.extend(fut.result())
            except UpstreamError:
                failed.append(c)
    return items, failed


def fetch_range(start: int, end: int, latest: int | None = None,
                deadline: float | None = None):
    """[start, end] 회차 당첨 정보. (오름차순 DRAW 리스트, 못 가져온 회차 리스트).

    한 건도 가져오지 못하고 호출 실패가 있으면 UpstreamError.
    전체 작업은 deadline(없으면 지금부터 REQUEST_BUDGET초) 안에서 끝낸다.
    시간이 모자라 못 받은 회차는 missing으로 돌려준다.
    """
    start, end = int(start), int(end)
    if deadline is None:
        deadline = new_deadline()
    if latest is None:
        latest = get_latest(deadline)[0]
    end = min(end, latest)
    if start > end:
        return [], []

    found: dict[int, dict] = {}
    any_failed = False

    def absorb(raw_items):
        for raw in raw_items:
            d = normalize(raw)
            if start <= d["round"] <= end and _valid_draw(d):
                found[d["round"]] = d

    planned = plan_centers(start, end, latest)
    items, failed = _run_parallel(planned, True, RETRIES, deadline)
    absorb(items)
    any_failed |= bool(failed)

    # 빈 구간은 다른 center로 다시 호출 (캐시 무시, 구간당 한 번).
    # 실패했던 center는 피해서 같은 고장 지점을 다시 부르지 않는다.
    # 계획한 호출이 절반 넘게 실패했으면 서버 자체가 불안정한 것이므로 더 부르지 않고,
    # 남은 시간이 1회 호출에도 모자라면 보충하지 않는다.
    upstream_unhealthy = len(failed) * 2 > len(planned)
    if upstream_unhealthy or _remaining(deadline) < MIN_ATTEMPT * 2:
        gaps = []
    else:
        gaps = [r for r in range(start, end + 1) if r not in found]
    avoid = set(failed)
    gap_centers: list[int] = []
    covered: set[int] = set()
    for r in gaps:
        if r in covered or len(gap_centers) >= MAX_GAP_CALLS:
            continue
        # r을 창 아래쪽에 두면 위쪽 빈칸도 함께 덮인다 (r+5 -> r..r+9)
        candidates = [r + WINDOW_HALF_BELOW, r + 2, r, r - 3]
        candidates = [min(max(c, 1), latest) for c in candidates]
        c = next((c for c in candidates if c not in avoid and c not in gap_centers),
                 candidates[0])
        gap_centers.append(c)
        avoid.add(c)
        covered.update(range(c - WINDOW_HALF_BELOW, c + WINDOW_HALF_ABOVE + 1))
    if gap_centers:
        items, failed = _run_parallel(gap_centers, False, 0, deadline)
        absorb(items)
        any_failed |= bool(failed)

    draws = [found[r] for r in sorted(found)]
    missing = [r for r in range(start, end + 1) if r not in found]
    if not draws and any_failed:
        raise UpstreamError("동행복권 서버에서 데이터를 받지 못했습니다")
    return draws, missing
