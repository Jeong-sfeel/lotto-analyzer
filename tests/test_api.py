"""네트워크 없이 동행복권 서버를 흉내 내어 백엔드를 검사한다."""
import http.client
import json
import random
import urllib.error
from urllib.parse import parse_qs, urlparse

import pytest

import app as app_module
import lotto_client

LATEST = 1252

SAMPLE_1104 = {
    "winType0": 0, "winType1": 12, "winType2": 1, "winType3": 2, "gmSqNo": 5133,
    "ltEpsd": 1104, "tm1WnNo": 1, "tm2WnNo": 7, "tm3WnNo": 21, "tm4WnNo": 30,
    "tm5WnNo": 35, "tm6WnNo": 38, "bnsWnNo": 2, "ltRflYmd": "20240127",
    "rnk1WnNope": 15, "rnk1WnAmt": 1817193100, "rnk1SumWnAmt": 27257896500,
    "rnk2WnNope": 76, "rnk2WnAmt": 59776089, "rnk2SumWnAmt": 4542982764,
    "rnk3WnNope": 3000, "rnk3WnAmt": 1514328, "rnk3SumWnAmt": 4542984000,
    "rnk4WnNope": 148589, "rnk4WnAmt": 50000, "rnk4SumWnAmt": 7429450000,
    "rnk5WnNope": 2490276, "rnk5WnAmt": 5000, "rnk5SumWnAmt": 12451380000,
    "sumWnNope": 2641956, "rlvtEpsdSumNtslAmt": 56224692000,
    "wholEpsdSumNtslAmt": 112449384000, "excelRnk": "1등",
}


def make_raw(rnd):
    if rnd == 1104:
        return dict(SAMPLE_1104)
    rng = random.Random(rnd)
    picks = rng.sample(range(1, 46), 7)
    nums = sorted(picks[:6])
    raw = {"ltEpsd": rnd, "ltRflYmd": "20021207", "bnsWnNo": picks[6]}
    for i, n in enumerate(nums, 1):
        raw[f"tm{i}WnNo"] = n
    for k in ("rnk1WnNope", "rnk1WnAmt", "rnk1SumWnAmt", "rnk2WnNope", "rnk2WnAmt",
              "rnk3WnNope", "rnk3WnAmt", "rnk4WnNope", "rnk5WnNope", "sumWnNope",
              "rlvtEpsdSumNtslAmt"):
        raw[k] = rnd
    return raw


class FakeUpstream:
    """center 의미를 실제 서버와 같게 흉내: N+4..N-5, 끝에서는 잘려도 10개를 채움."""

    def __init__(self, latest=LATEST):
        self.latest = latest
        self.calls = []
        self.fail_centers = set()      # 항상 실패하는 center
        self.flaky = {}                # center -> 남은 실패 횟수
        self.absent_rounds = set()     # 서버 데이터에 없는 회차
        self.html_ok = True

    def window_rounds(self, c):
        if c > self.latest or c < 1:
            return []
        hi, lo = c + 4, c - 5
        if hi > self.latest:
            hi, lo = self.latest, self.latest - 9
        if lo < 1:
            lo, hi = 1, min(10, self.latest)
        return list(range(hi, lo - 1, -1))

    def __call__(self, url, timeout=None):
        self.calls.append(url)
        if url == lotto_client.RESULT_URL:
            if not self.html_ok:
                raise urllib.error.URLError("down")
            return (f'<html><input type="hidden" class="opt_val" id="opt_val" '
                    f'value="{self.latest}"><option value="{self.latest}">'
                    f'</html>').encode()
        q = parse_qs(urlparse(url).query)
        c = int(q["srchLtEpsd"][0])
        if c in self.fail_centers:
            raise urllib.error.URLError("boom")
        if self.flaky.get(c, 0) > 0:
            self.flaky[c] -= 1
            return b"<html>redirected home</html>"
        rounds = [r for r in self.window_rounds(c) if r not in self.absent_rounds]
        body = {"resultCode": None, "resultMessage": None,
                "data": {"list": [make_raw(r) for r in rounds]}}
        return json.dumps(body).encode()

    def window_calls(self):
        return [int(parse_qs(urlparse(u).query)["srchLtEpsd"][0])
                for u in self.calls if "srchLtEpsd" in u]


@pytest.fixture
def fake(monkeypatch):
    lotto_client.clear_cache()
    f = FakeUpstream()
    monkeypatch.setattr(lotto_client, "_http_get", f)
    monkeypatch.setattr(lotto_client, "_sleep", lambda s: None)
    yield f
    lotto_client.clear_cache()


@pytest.fixture
def client():
    app_module.app.config["TESTING"] = True
    return app_module.app.test_client()


# ----------------------------------------------------------------- normalize

def test_normalize_sample_1104():
    d = lotto_client.normalize(SAMPLE_1104)
    assert d == {
        "round": 1104, "date": "2024-01-27", "numbers": [1, 7, 21, 30, 35, 38],
        "bonus": 2, "first_winners": 15, "first_prize": 1817193100,
        "first_total": 27257896500, "second_winners": 76, "second_prize": 59776089,
        "third_winners": 3000, "third_prize": 1514328, "fourth_winners": 148589,
        "fifth_winners": 2490276, "total_winners": 2641956, "sales": 56224692000,
    }


def test_normalize_old_round_derives_first_total():
    raw = dict(SAMPLE_1104, ltEpsd=100, rnk1WnNope=4, rnk1WnAmt=3315315525, rnk1SumWnAmt=0)
    assert lotto_client.normalize(raw)["first_total"] == 4 * 3315315525
    raw = dict(SAMPLE_1104, rnk1WnNope=0, rnk1WnAmt=0, rnk1SumWnAmt=0)
    assert lotto_client.normalize(raw)["first_total"] == 0


# ----------------------------------------------------------------- planning

@pytest.mark.parametrize("start,end", [
    (1, 1), (1, 10), (1, 200), (100, 200), (3, 47), (1053, 1252), (1250, 1252),
    (1243, 1252), (1, LATEST), (555, 555), (17, 116),
])
def test_plan_centers_cover_range_without_gaps(start, end):
    f = FakeUpstream()
    centers = lotto_client.plan_centers(start, end, LATEST)
    assert all(1 <= c <= LATEST for c in centers)
    assert len(centers) == len(set(centers))
    covered = set()
    for c in centers:
        covered.update(f.window_rounds(c))
    assert set(range(start, end + 1)) <= covered
    # 낭비 없이 대략 10회차당 1번
    assert len(centers) <= (end - start + 1) // 10 + 2


def test_fetch_range_full_range_one_pass(fake):
    draws, missing = lotto_client.fetch_range(100, 200, LATEST)
    assert missing == []
    assert [d["round"] for d in draws] == list(range(100, 201))
    # 첫 계획만으로 다 덮여서 빈칸 보충 호출 없음
    assert len(fake.window_calls()) == len(lotto_client.plan_centers(100, 200, LATEST))


def test_fetch_range_dedupes_sorts_and_filters(fake):
    draws, missing = lotto_client.fetch_range(1, 1252, LATEST)
    rounds = [d["round"] for d in draws]
    assert rounds == sorted(set(rounds)) == list(range(1, 1253))
    assert missing == []
    d = next(x for x in draws if x["round"] == 1104)
    assert d["numbers"] == [1, 7, 21, 30, 35, 38]


def test_fetch_range_filters_out_of_range_rounds(fake):
    draws, _ = lotto_client.fetch_range(1247, 1249, LATEST)
    assert [d["round"] for d in draws] == [1247, 1248, 1249]


def test_retry_recovers_from_transient_failure(fake):
    centers = lotto_client.plan_centers(100, 200, LATEST)
    fake.flaky[centers[0]] = 2  # 2번 실패 후 성공 (재시도 2회)
    draws, missing = lotto_client.fetch_range(100, 200, LATEST)
    assert missing == [] and len(draws) == 101
    assert fake.window_calls().count(centers[0]) == 3


def test_gap_fill_recovers_failed_window(fake):
    centers = lotto_client.plan_centers(100, 200, LATEST)
    bad = centers[3]
    fake.fail_centers.add(bad)
    draws, missing = lotto_client.fetch_range(100, 200, LATEST)
    # 다른 center로 빈칸을 다시 채움
    assert missing == [] and len(draws) == 101
    assert len(fake.window_calls()) > len(centers)


def test_missing_reported_when_upstream_lacks_rounds(fake):
    fake.absent_rounds.update({150, 151})
    draws, missing = lotto_client.fetch_range(100, 200, LATEST)
    assert missing == [150, 151]
    assert len(draws) == 99


def test_total_failure_raises(fake, monkeypatch):
    monkeypatch.setattr(lotto_client, "_http_get",
                        lambda url, timeout=None: (_ for _ in ()).throw(urllib.error.URLError("x")))
    with pytest.raises(lotto_client.UpstreamError):
        lotto_client.fetch_range(100, 120, LATEST)


def test_failures_are_not_cached(fake):
    fake.fail_centers.add(500)
    with pytest.raises(lotto_client.UpstreamError):
        lotto_client.fetch_window(500)
    fake.fail_centers.clear()
    assert len(lotto_client.fetch_window(500)) == 10


def test_window_cache_hits(fake):
    lotto_client.fetch_window(700)
    lotto_client.fetch_window(700)
    assert fake.window_calls().count(700) == 1


def test_empty_window_is_not_retried(fake):
    assert lotto_client.fetch_window(LATEST + 1) == []
    assert fake.window_calls().count(LATEST + 1) == 1


# ----------------------------------------------------------------- latest

def test_get_latest_from_html(fake):
    assert lotto_client.get_latest() == (LATEST, "2002-12-07")


def test_get_latest_fallback_probing(fake, monkeypatch):
    fake.html_ok = False
    monkeypatch.setattr(lotto_client, "_estimate_latest", lambda now=None: LATEST + 7)
    assert lotto_client.get_latest()[0] == LATEST
    lotto_client.clear_cache()
    monkeypatch.setattr(lotto_client, "_estimate_latest", lambda now=None: LATEST - 30)
    assert lotto_client.get_latest()[0] == LATEST


def test_get_latest_html_stale(fake):
    fake.latest = LATEST + 1  # HTML이 1252로 남아 있는 경우를 흉내
    orig = fake.__call__

    def stale(url, timeout=None):
        if url == lotto_client.RESULT_URL:
            return b'<input id="opt_val" value="1252">'
        return orig(url, timeout)

    lotto_client._http_get = stale
    try:
        assert lotto_client.get_latest()[0] == LATEST + 1
    finally:
        lotto_client._http_get = fake


def test_estimate_latest():
    from datetime import datetime
    kst = lotto_client.KST
    assert lotto_client._estimate_latest(datetime(2002, 12, 7, 21, 0, tzinfo=kst)) == 1
    assert lotto_client._estimate_latest(datetime(2024, 1, 27, 21, 0, tzinfo=kst)) == 1104
    assert lotto_client._estimate_latest(datetime(2024, 1, 27, 19, 0, tzinfo=kst)) == 1103
    assert lotto_client._estimate_latest(datetime(2024, 1, 30, 12, 0, tzinfo=kst)) == 1104


# ----------------------------------------------------------------- HTTP API

@pytest.mark.parametrize("qs,msg_part", [
    ("", "start"),
    ("start=1", "end"),
    ("start=a&end=10", "정수"),
    ("start=1.5&end=10", "정수"),
    ("start=0&end=10", "1 이상"),
    ("start=-3&end=10", "1 이상"),
    ("start=20&end=10", "클 수 없습니다"),
    ("start=1&end=201", "최대 200"),
])
def test_validation_errors_without_upstream(client, monkeypatch, qs, msg_part):
    def boom(*a, **k):
        raise AssertionError("검증 실패 시 업스트림을 부르면 안 됨")
    monkeypatch.setattr(lotto_client, "_http_get", boom)
    r = client.get(f"/api/draws?{qs}")
    assert r.status_code == 400
    assert msg_part in r.get_json()["error"]
    assert r.headers["Cache-Control"] == "no-store"


def test_end_beyond_latest_is_400(client, fake):
    r = client.get(f"/api/draws?start={LATEST - 5}&end={LATEST + 1}")
    assert r.status_code == 400
    assert str(LATEST) in r.get_json()["error"]


def test_draws_ok_past_range(client, fake):
    r = client.get("/api/draws?start=100&end=200")
    assert r.status_code == 200
    body = r.get_json()
    assert list(body) == ["start", "end", "count", "latest", "draws", "missing"]
    assert body["count"] == 101 and body["latest"] == LATEST and body["missing"] == []
    assert body["draws"][0]["round"] == 100 and body["draws"][-1]["round"] == 200
    assert r.headers["Cache-Control"] == "public, s-maxage=86400, stale-while-revalidate=604800"


def test_draws_ok_including_latest(client, fake):
    r = client.get(f"/api/draws?start={LATEST - 199}&end={LATEST}")
    assert r.status_code == 200 and r.get_json()["count"] == 200
    assert r.headers["Cache-Control"] == "public, s-maxage=600, stale-while-revalidate=3600"


def test_draws_200_rounds_exact_limit(client, fake):
    r = client.get("/api/draws?start=1&end=200")
    assert r.status_code == 200 and r.get_json()["count"] == 200


def test_draws_partial_missing_not_cached(client, fake):
    fake.absent_rounds.add(150)
    r = client.get("/api/draws?start=100&end=200")
    assert r.status_code == 200
    body = r.get_json()
    assert body["missing"] == [150] and body["count"] == 100
    assert r.headers["Cache-Control"] == "no-store"


def test_draws_upstream_down_is_502(client, fake):
    fake.fail_centers.update(range(1, LATEST + 2))
    r = client.get("/api/draws?start=100&end=120")
    assert r.status_code == 502
    assert "error" in r.get_json()
    assert r.headers["Cache-Control"] == "no-store"


def test_latest_endpoint(client, fake):
    r = client.get("/api/latest")
    assert r.status_code == 200
    assert r.get_json() == {"latest": LATEST, "date": "2002-12-07"}
    assert r.headers["Cache-Control"] == "public, s-maxage=600, stale-while-revalidate=3600"


def test_latest_endpoint_502(client, monkeypatch):
    lotto_client.clear_cache()
    monkeypatch.setattr(lotto_client, "_sleep", lambda s: None)
    monkeypatch.setattr(lotto_client, "_http_get",
                        lambda url, timeout=None: (_ for _ in ()).throw(urllib.error.URLError("x")))
    r = client.get("/api/latest")
    assert r.status_code == 502
    assert r.headers["Cache-Control"] == "no-store"
    lotto_client.clear_cache()


def test_health_and_index(client):
    assert client.get("/api/health").get_json() == {"ok": True}
    assert client.get("/").status_code == 200


def test_incomplete_read_is_retried_then_502(client, fake, monkeypatch):
    lotto_client.get_latest()  # 최신 회차는 정상으로 캐시
    calls = []

    def broken(url, timeout=None):
        calls.append(url)
        raise http.client.IncompleteRead(b"")
    monkeypatch.setattr(lotto_client, "_http_get", broken)
    r = client.get("/api/draws?start=100&end=105")
    assert r.status_code == 502 and "error" in r.get_json()
    assert len(calls) >= 3  # 재시도함


def test_get_latest_html_incomplete_read_falls_back(fake, monkeypatch):
    def html_broken(url, timeout=None):
        if url == lotto_client.RESULT_URL:
            raise http.client.IncompleteRead(b"")
        return fake(url, timeout)
    monkeypatch.setattr(lotto_client, "_http_get", html_broken)
    monkeypatch.setattr(lotto_client, "_estimate_latest", lambda now=None: LATEST - 1)
    assert lotto_client.get_latest()[0] == LATEST


# ----------------------------------------------------------------- time budget

def _hung_upstream(monkeypatch, timeout=0.2, budget=0.6):
    """모든 업스트림 호출이 소켓 시간 제한까지 멈췄다가 실패하는 상황."""
    import time
    calls = []

    def hung(url, timeout=None):
        calls.append(timeout)
        time.sleep(timeout)
        raise TimeoutError("timed out")

    lotto_client.clear_cache()
    monkeypatch.setattr(lotto_client, "TIMEOUT", timeout)
    monkeypatch.setattr(lotto_client, "REQUEST_BUDGET", budget)
    monkeypatch.setattr(lotto_client, "MIN_ATTEMPT", 0.05)
    monkeypatch.setattr(lotto_client, "BACKOFF", 0.01)
    monkeypatch.setattr(lotto_client, "_http_get", hung)
    return calls


@pytest.mark.parametrize("cold", [False, True])
def test_draws_respects_time_budget_when_upstream_hangs(client, monkeypatch, cold):
    import time
    calls = _hung_upstream(monkeypatch)
    if not cold:
        lotto_client._latest_cache.set("latest", (LATEST, "2026-11-28"), 300)
    t = time.monotonic()
    r = client.get(f"/api/draws?start={LATEST - 199}&end={LATEST}")
    elapsed = time.monotonic() - t
    lotto_client.clear_cache()
    assert r.status_code == 502 and "error" in r.get_json()
    assert r.headers["Cache-Control"] == "no-store"
    # 예산 0.6초 + 진행 중이던 호출 1건(0.2초) 정도에서 끝나야 함
    assert elapsed < 1.2, elapsed
    # 호출마다 남은 시간 이하로 시간 제한을 줄여서 보냄
    assert all(c <= 0.2 + 1e-9 for c in calls)


def test_latest_respects_time_budget_when_upstream_hangs(client, monkeypatch):
    import time
    _hung_upstream(monkeypatch)
    t = time.monotonic()
    r = client.get("/api/latest")
    elapsed = time.monotonic() - t
    lotto_client.clear_cache()
    assert r.status_code == 502 and "error" in r.get_json()
    assert elapsed < 1.2, elapsed


def test_gap_phase_skipped_when_most_windows_fail(fake):
    centers = lotto_client.plan_centers(100, 200, LATEST)
    fake.fail_centers.update(range(1, LATEST + 2))
    fake.fail_centers.discard(centers[0])  # 한 곳만 살아 있음
    draws, missing = lotto_client.fetch_range(100, 200, LATEST)
    assert draws and missing
    # 계획한 center만 (재시도 포함) 부르고 빈칸 보충 호출은 하지 않음
    assert set(fake.window_calls()) <= set(centers)
