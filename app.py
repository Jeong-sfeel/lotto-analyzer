"""로또 당첨번호 수집·분석기 - Flask 백엔드 (Vercel Python 런타임 / 로컬 공용)."""
from __future__ import annotations

import os

from flask import Flask, jsonify, render_template, request
from jinja2 import TemplateNotFound

import lotto_client

MAX_SPAN = 200  # 요청 1건당 최대 회차 수

CACHE_LATEST = "public, s-maxage=600, stale-while-revalidate=3600"
CACHE_PAST = "public, s-maxage=86400, stale-while-revalidate=604800"
NO_STORE = "no-store"

app = Flask(__name__, static_folder="public/static", static_url_path="/static")
app.json.ensure_ascii = False
app.json.sort_keys = False


def _error(message: str, status: int):
    resp = jsonify({"error": message})
    resp.status_code = status
    resp.headers["Cache-Control"] = NO_STORE
    return resp


def _parse_int(name: str):
    raw = request.args.get(name, "").strip()
    if not raw:
        return None, f"'{name}' 값(회차)을 입력해 주세요."
    try:
        return int(raw), None
    except ValueError:
        return None, f"'{name}' 값은 정수(회차 번호)여야 합니다: {raw[:20]}"


@app.get("/")
def index():
    try:
        return render_template("index.html")
    except TemplateNotFound:
        return "로또 분석기 화면(templates/index.html)이 아직 없습니다.", 200


@app.get("/api/health")
def health():
    resp = jsonify({"ok": True})
    resp.headers["Cache-Control"] = NO_STORE
    return resp


@app.get("/api/latest")
def api_latest():
    try:
        latest, draw_date = lotto_client.get_latest(lotto_client.new_deadline())
    except lotto_client.UpstreamError:
        return _error("동행복권 서버에서 최신 회차를 가져오지 못했습니다. 잠시 후 다시 시도해 주세요.", 502)
    resp = jsonify({"latest": latest, "date": draw_date})
    resp.headers["Cache-Control"] = CACHE_LATEST
    return resp


@app.get("/api/draws")
def api_draws():
    start, err = _parse_int("start")
    if err:
        return _error(err, 400)
    end, err = _parse_int("end")
    if err:
        return _error(err, 400)
    if start < 1:
        return _error("시작 회차는 1 이상이어야 합니다.", 400)
    if start > end:
        return _error("시작 회차가 종료 회차보다 클 수 없습니다.", 400)
    if end - start + 1 > MAX_SPAN:
        return _error(f"한 번에 최대 {MAX_SPAN}회차까지 요청할 수 있습니다.", 400)

    # 최신 회차 확인과 수집이 같은 시간 예산(REQUEST_BUDGET초)을 나눠 쓴다
    deadline = lotto_client.new_deadline()
    try:
        latest, _ = lotto_client.get_latest(deadline)
    except lotto_client.UpstreamError:
        return _error("동행복권 서버에서 최신 회차를 가져오지 못했습니다. 잠시 후 다시 시도해 주세요.", 502)
    if end > latest:
        return _error(f"종료 회차는 최신 회차({latest}회) 이하여야 합니다.", 400)

    try:
        draws, missing = lotto_client.fetch_range(start, end, latest, deadline)
    except lotto_client.UpstreamError:
        return _error("동행복권 서버에서 당첨번호를 가져오지 못했습니다. 잠시 후 다시 시도해 주세요.", 502)

    resp = jsonify(
        {
            "start": start,
            "end": end,
            "count": len(draws),
            "latest": latest,
            "draws": draws,
            "missing": missing,
        }
    )
    if missing:
        # 일시적 실패로 빠진 결과가 CDN에 하루 동안 남지 않도록
        resp.headers["Cache-Control"] = NO_STORE
    elif end < latest:
        resp.headers["Cache-Control"] = CACHE_PAST
    else:
        resp.headers["Cache-Control"] = CACHE_LATEST
    return resp


if __name__ == "__main__":
    port = int(os.environ.get("PORT", "5000"))
    app.run(host="127.0.0.1", port=port, debug=False, use_reloader=False)
