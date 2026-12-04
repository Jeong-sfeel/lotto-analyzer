"""실제 동행복권 서버 확인용. LOTTO_LIVE=1 일 때만 실행된다."""
import os

import pytest

import lotto_client

pytestmark = pytest.mark.skipif(os.environ.get("LOTTO_LIVE") != "1",
                                reason="LOTTO_LIVE=1 일 때만 실제 서버 호출")


def test_live_fetch_100_to_200():
    lotto_client.clear_cache()
    latest, date = lotto_client.get_latest()
    assert latest >= 1252 and len(date) == 10
    draws, missing = lotto_client.fetch_range(100, 200, latest)
    assert missing == []
    assert len(draws) == 101
    assert [d["round"] for d in draws] == list(range(100, 201))
    r100 = draws[0]
    assert r100["round"] == 100
    nums = r100["numbers"]
    assert len(nums) == 6 and len(set(nums)) == 6
    assert all(isinstance(n, int) and 1 <= n <= 45 for n in nums)
    print("latest", latest, date, "round100", r100["date"], nums, "bonus", r100["bonus"])
