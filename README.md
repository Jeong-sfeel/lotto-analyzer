# 로또 당첨번호 수집·분석기 (lotto-analyzer)

## 소개

동행복권 로또 6/45의 역대 당첨번호를 회차 구간만 입력하면 자동으로 모아서, 번호별 출현 빈도와 여러 패턴을 그래프로 보여 주는 웹페이지입니다. 분석 결과로 추천 번호를 만들 수 있고, 데이터는 CSV·엑셀로 내려받을 수 있습니다. 로그인이나 파일 업로드 같은 수동 작업은 없습니다.

- 배포 주소: https://lotto-analyzer-opal.vercel.app

![로또 당첨번호 분석기 화면](docs/screenshot.png)

## 주요 기능

- **회차 구간 수집**: 시작·종료 회차(예: 100~200회)를 입력하거나 `최근 10회 / 50회 / 100회 / 전체` 빠른 선택을 누릅니다. 처음 열면 최근 100회를 자동으로 수집합니다.
  - 최신 회차는 매번 동행복권에서 확인합니다. 회차 번호를 코드에 적어 두지 않으므로 매주 새 회차가 자동으로 반영됩니다.
  - 화면은 구간을 100회씩 나눠 동시에 3개까지 요청하고 진행 막대로 보여 줍니다.
  - 일부 회차를 받지 못하면 빠진 회차 목록을 경고로 보여 주고, `빠진 회차 다시 받기`로 그 부분만 다시 받습니다. 수집이 실패하면 진행 문구에 `수집 실패`로 표시됩니다.
- **분석 그래프 (Chart.js)**
  - 요약 (분석 회차, 가장 많이·적게 나온 번호 등)
  - 번호별 출현 빈도 (1~45, 보너스 번호 포함 여부 선택)
  - 많이 나온 번호 TOP 10 / 적게 나온 번호 BOTTOM 10
  - 번호 구간별 분포 (1~10, 11~20, 21~30, 31~40, 41~45)
  - 연속번호와 끝수
  - 홀짝 비율 분포 / 고저 비율 분포
  - 당첨번호 합계 추이와 분포
  - 번호별 미출현 회차 (마지막으로 나온 뒤 몇 회째 안 나왔는지)
  - 함께 자주 나온 번호 쌍 TOP 10
  - 1등 당첨금과 당첨자 수
  - 최근 회차 출현표 (히트맵)
  - 당첨번호 표 (검색, 페이지 나눔)
- **추천 번호 만들기** (1~10세트, 복사 가능)
  - 빈도 가중: 많이 나온 번호일수록 잘 뽑힘
  - 저빈도 가중: 적게 나왔거나 오래 안 나온 번호일수록 잘 뽑힘
  - 균형형: 홀짝 2:4~4:2, 고저 2:4~4:2, 합계는 구간 합계의 25~75% 분위 안, 연속번호 최대 1쌍
  - 완전 무작위: 1~45 균등 추첨
  - 난수는 브라우저의 `crypto.getRandomValues`를 씁니다.
- **내려받기**
  - CSV: UTF-8 BOM이 붙어 있어 엑셀에서 열어도 한글이 깨지지 않습니다.
  - 엑셀(.xlsx): `당첨번호`, `번호별통계`, `추천번호` 3개 시트
  - 파일 이름은 `lotto_<시작>-<종료>.csv` / `.xlsx` 형식입니다.

## 기술 스택

| 구분 | 사용 기술 |
|---|---|
| 백엔드 | Python 3.10~3.12, Flask 3.1 (동행복권 호출은 표준 라이브러리 `urllib`만 사용) |
| 프런트엔드 | HTML, CSS, 순수 JavaScript (빌드 과정 없음) |
| 그래프 | Chart.js 4.5.1 (`public/static/vendor`에 포함) |
| 엑셀 | SheetJS xlsx 0.20.3 (`public/static/vendor/xlsx.full.min.js`, 브라우저에서 파일 생성) |
| 테스트 | pytest (가짜 동행복권 서버로 네트워크 없이 검사) |
| 배포 | Vercel Python 런타임 (Flask 자동 인식), 서울 리전 `icn1` |

## 설치·실행 방법 (Windows, VS Code)

1. VS Code에서 `lotto_analyzer` 폴더를 엽니다 (`파일` → `폴더 열기`).
2. 터미널을 엽니다 (`` Ctrl+` ``). Python 3.10 이상이 필요합니다 (`python --version`으로 확인).
3. 가상환경을 만들고 켭니다.

   ```powershell
   python -m venv .venv
   .venv\Scripts\activate
   ```

   PowerShell에서 실행 정책 오류가 나면 `Set-ExecutionPolicy -Scope CurrentUser RemoteSigned`를 한 번 실행하거나, 명령 프롬프트(cmd)에서 `.venv\Scripts\activate.bat`을 씁니다.

4. 패키지를 설치합니다.

   ```powershell
   pip install -r requirements.txt
   ```

5. 서버를 실행합니다.

   ```powershell
   python app.py
   ```

6. 브라우저에서 <http://127.0.0.1:5000> 을 엽니다. 최근 100회가 자동으로 수집됩니다.

다른 포트를 쓰려면 `PORT` 환경 변수를 지정합니다 (PowerShell: `$env:PORT=5058; python app.py`).

macOS/Linux에서는 `source .venv/bin/activate`, `python3 app.py`를 씁니다.

## 테스트

```powershell
pip install -r requirements-dev.txt
python -m pytest
```

- `tests/test_api.py`: 가짜 동행복권 서버로 수집 계획, 재시도, 빈칸 보충, 최신 회차 확인, API 검증·오류 코드·캐시 헤더, 업스트림이 멈췄을 때의 시간 제한을 검사합니다. 네트워크를 쓰지 않습니다.
- `tests/test_static.py`: CSV BOM이 소스에 이스케이프(`﻿`)로 적혀 있는지 검사합니다.
- `tests/test_live.py`: 실제 동행복권 서버에서 100~200회를 받아 봅니다. 기본으로는 건너뛰고, 환경 변수를 켜야 실행됩니다.

  ```powershell
  $env:LOTTO_LIVE=1; python -m pytest tests/test_live.py -s
  ```

## Vercel 배포

`app.py`가 Flask 객체 `app`을 내보내므로 Vercel이 별도 설정 없이 Flask 앱으로 인식합니다. `public/` 아래 파일(`public/static/...`)은 Vercel CDN이 바로 제공합니다.

### 방법 1: GitHub 저장소 가져오기

1. 이 폴더를 GitHub 저장소로 올립니다.
2. <https://vercel.com/new> 에서 그 저장소를 `Import` 합니다.
3. Framework Preset은 자동 감지(Flask/Other) 그대로 두고 `Deploy`를 누릅니다. 빌드 명령이나 환경 변수는 필요 없습니다.
4. 이후 `main` 브랜치에 push하면 자동으로 다시 배포됩니다.

### 방법 2: Vercel CLI

```powershell
npm i -g vercel
vercel login
vercel          # 미리보기 배포
vercel --prod   # 운영 배포
```

### 리전을 `icn1`(서울)로 고정한 이유

`vercel.json`:

```json
{
  "regions": ["icn1"]
}
```

- 동행복권 서버는 국내에 있습니다. 서울 리전에서 호출하면 왕복 지연이 짧아 수집이 빠릅니다.
- 해외 IP에서 오는 요청은 국내 사이트에서 막히거나 다르게 응답할 가능성이 있습니다. 국내 리전에서 호출하면 그 위험을 줄일 수 있습니다. (서울 리전에서 실제로 정상 응답하는 것을 확인했습니다.)

## 폴더 구조

```text
lotto_analyzer/
├─ app.py                 Flask 앱: 화면(/)과 API(/api/...)
├─ lotto_client.py        동행복권 호출·재시도·캐시·정규화
├─ templates/
│  └─ index.html          화면 (한국어 UI)
├─ public/
│  └─ static/             Vercel CDN이 제공하는 정적 파일 (/static/...)
│     ├─ app.js           수집·분석·그래프·추천·내려받기
│     ├─ style.css
│     └─ vendor/          chart.umd.min.js, xlsx.full.min.js
├─ tests/
│  ├─ test_api.py         네트워크 없는 백엔드 테스트
│  ├─ test_static.py      프런트엔드 소스 정적 검사
│  └─ test_live.py        실제 서버 확인 (LOTTO_LIVE=1)
├─ requirements.txt       실행용 (Flask)
├─ requirements-dev.txt   테스트용 (pytest 추가)
├─ pytest.ini
└─ vercel.json            리전 설정 (icn1)
```

## API

모든 응답은 JSON입니다. 오류 응답은 `{"error": "<한국어 설명>"}` 형식이고 `Cache-Control: no-store`가 붙습니다.

### `GET /api/latest`

최신 회차와 추첨일.

```json
{"latest": 1252, "date": "2026-11-28"}
```

- 캐시: `public, s-maxage=600, stale-while-revalidate=3600`
- 동행복권 서버 문제로 확인하지 못하면 `502`

### `GET /api/draws?start=S&end=E`

S회부터 E회까지의 당첨 정보 (회차 오름차순, 중복 없음).

```json
{
  "start": 1104, "end": 1104, "count": 1, "latest": 1252,
  "draws": [
    {"round": 1104, "date": "2024-01-27", "numbers": [1, 7, 21, 30, 35, 38], "bonus": 2,
     "first_winners": 15, "first_prize": 1817193100, "first_total": 27257896500,
     "second_winners": 76, "second_prize": 59776089, "third_winners": 3000, "third_prize": 1514328,
     "fourth_winners": 148589, "fifth_winners": 2490276, "total_winners": 2641956,
     "sales": 56224692000}
  ],
  "missing": []
}
```

| 항목 | 뜻 |
|---|---|
| `first_prize` / `second_prize` / `third_prize` | 등수별 1인당 당첨금 (원) |
| `first_total` | 1등 총 당첨금 (원). 초기 회차는 원본 값이 0이라 `인원 × 1인당 금액`으로 계산 |
| `*_winners` | 등수별 당첨자 수 |
| `sales` | 그 회차 총 판매액 (원) |
| `missing` | 재시도 후에도 받지 못한 회차 목록 |

- 검증: S, E는 정수, `1 ≤ S ≤ E ≤ 최신 회차`, 한 번에 최대 **200회차** (`E - S + 1 ≤ 200`). 어기면 `400`.
- 동행복권에서 한 건도 받지 못하면 `502`.
- 일부만 받으면 `200`으로 응답하고 빠진 회차를 `missing`에 넣습니다. 이때는 CDN에 남지 않도록 `no-store`입니다.
- 캐시: E가 최신 회차보다 작으면(이미 끝난 회차만) `public, s-maxage=86400, stale-while-revalidate=604800`, 최신 회차를 포함하면 `public, s-maxage=600, stale-while-revalidate=3600`.
- 시간 제한: 요청 1건은 최신 회차 확인과 수집을 합쳐 약 **22초** 안에 끝납니다. 동행복권 서버가 응답하지 않으면 그때까지 받은 것만 돌려주거나(`missing`) `502`를 돌려줍니다. 화면의 요청 제한 시간(45초)과 Vercel 함수 제한(60초)보다 짧습니다.

### `GET /api/health`

```json
{"ok": true}
```

## 데이터 출처와 수집 방식

데이터는 동행복권(<https://www.dhlottery.co.kr>)이 공개한 당첨결과입니다. 2026년 12월에 실제 사이트 구조를 확인해 만들었습니다.

1. **예전 API는 쓸 수 없습니다.** 인터넷 예제에 많이 나오는 `https://www.dhlottery.co.kr/common.do?method=getLottoNumber&drwNo=N`은 이제 홈페이지로 `302` 리다이렉트되어 JSON을 주지 않습니다.
2. **새 JSON 주소**를 씁니다. 동행복권 당첨결과 페이지(`/lt645/result`)가 내부적으로 부르는 주소입니다.

   ```text
   GET https://www.dhlottery.co.kr/lt645/selectPstLt645InfoNew.do?srchDir=center&srchLtEpsd=N
   ```

   - N을 가운데로 한 **10회차 단위 페이지**(N+4 ~ N-5)를 돌려줍니다. 양 끝에서는 범위가 잘려도 10개를 채웁니다 (예: N=1 → 1~10회).
   - 그래서 S~E 구간은 10회차 간격의 center 호출 몇 번으로 덮습니다 (100회 ≈ 11번 호출).
   - 브라우저 User-Agent와 `Referer: https://www.dhlottery.co.kr/lt645/result`를 함께 보냅니다.
3. **최신 회차**는 `https://www.dhlottery.co.kr/lt645/result` HTML 안의 `<input id="opt_val" value="1252">` 값으로 확인하고, center 호출로 실제 데이터가 있는지 다시 확인합니다. HTML을 읽지 못하면 날짜로 추정(1회 = 2002-12-07, 매주 토요일 약 20:45 추첨)한 뒤 center 호출로 맞춥니다.
4. **안정성**
   - 동시 호출은 최대 8개, 실패 시 짧은 간격을 두고 최대 2번 재시도합니다.
   - 첫 호출에서 빈 구간이 생기면 다른 center로 한 번 더 받아 채웁니다. 대부분의 호출이 실패하면(서버 장애) 더 부르지 않습니다.
   - 받은 페이지는 서버 메모리에 잠시 캐시하고(10회가 꽉 찬 페이지 6시간), Vercel CDN도 위 `Cache-Control`대로 응답을 캐시합니다.

## 주의사항

- 이 페이지는 동행복권과 관계없는 **비공식** 분석 도구입니다. 정확한 당첨 확인은 동행복권 공식 홈페이지에서 하세요.
- 로또 추첨은 매 회차 **독립적인 무작위 추첨**입니다. 과거에 많이 나온 번호나 오래 안 나온 번호가 다음 회차에 더 잘 나오지 않습니다.
- 추천 번호는 통계를 재미로 보여 주는 기능일 뿐이며, **당첨 확률을 높이지 않습니다.** 구매는 본인 판단과 책임으로 하세요.
- 당첨 데이터의 권리는 동행복권에 있습니다. 동행복권 서버에 부담을 주지 않도록 요청 수를 제한하고 결과를 캐시합니다.
