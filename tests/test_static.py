"""프런트엔드 소스 정적 검사."""
from pathlib import Path

APP_JS = Path(__file__).resolve().parent.parent / "public" / "static" / "app.js"


def test_csv_bom_is_escaped_not_raw():
    # CSV 앞의 BOM은 눈에 안 보이는 실제 문자가 아니라 이스케이프로 적어 둔다.
    # (편집기·포매터가 보이지 않는 문자를 지우면 엑셀에서 한글이 깨진다)
    data = APP_JS.read_bytes()
    assert b"\xef\xbb\xbf" not in data
    assert rb'new Blob(["\uFEFF" + lines.join(' in data
