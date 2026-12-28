# 올팜팀자동매칭

GitHub Pages(화면) + Google Apps Script(서버) + Google Sheets(DB) 구조. 월 비용 0원.

- 화면: `index.html` (GitHub Pages)
- 바탕화면 설치: `manifest.json`, `sw.js`, `icon-*.png`, `apple-touch-icon.png`
- 카카오톡 미리보기 사진: `og-image.jpg`
- 서버: `Code.gs` (Apps Script 웹앱, JSON API)
- DB: 구글 시트 `올팜팀원전용` (팀원기록/이벤트기록/대기목록 + 자동 생성되는 `_체크기록`/`_세션`/`_설정`)
- 초기 데이터: `seed.json` (51개 팀 201명, Code.gs에 임베드됨)

## 배포 순서

### 1. Apps Script 서버 배포
1. 구글 시트 `올팜팀원전용` 열기 → 확장 프로그램 → Apps Script
2. `Code.gs` 내용 전체를 붙여넣고 저장
3. 함수 선택에서 `setup` 실행 (권한 승인) — 탭 생성 + 초기 팀 시딩 + 방장 임시 비밀번호 생성(실행 로그에 1회 표시)
4. 함수 선택에서 `installTrigger` 실행 — 10분마다 자동 탈퇴 검사
5. 배포 → 새 배포 → 웹 앱
   - 실행 계정: 나
   - 액세스 권한: 모든 사용자
6. 발급된 웹앱 URL 복사

### 2. 화면에 서버 주소 연결
`index.html` 상단 `CONFIG.API_URL`에 1번에서 복사한 웹앱 URL 입력.

### 3. GitHub Pages 켜기
1. 저장소 `alwayzallpam-pixel/allpam`에 `index.html` 업로드
2. Settings → Pages → Branch: `main` / 폴더: `/ (root)` → Save
3. 주소: https://alwayzallpam-pixel.github.io/allpam/

### 4. 운영 시작 전 체크
- 방장 화면(첫 화면 맨 아래 `Gapja2027`) 로그인 → **입장 코드 설정** 후 카카오톡 공지에 입장 코드와 함께 주소 공지
- 방장 비밀번호 변경 권장
- 구글 시트 공유 설정은 본인만 보기로 유지 (비밀번호 원문은 저장되지 않지만 팀원 링크가 있음)

## 규칙 요약
- 올팜그만하기: 누르면 12시간 뒤 자동으로 빠짐, 그 전에는 방장 화면에서 복구 가능
- 하루 기준은 새벽 4시 (방장 화면 → 하루 초기화 시간에서 변경)
- 등록 가능한 링크: alwayzshop.page.link / go-alwayz.ilevit.com / link.prod.ilevit.com
- 개인 비밀번호 4자리 (처음 만들 때 입장 코드 필요), 같은 폰 자동 로그인 180일
- 48시간 체크 없으면 자동 탈퇴 (기존 멤버는 비밀번호를 만든 날부터 7일 유예, 비밀번호 미등록자는 제외)
- 신규 신청도 입장 코드 필요, 신청 즉시 빈자리 자동 매칭 (3명→2명→1명 팀 순)
- 탈퇴/재등록 3회 이상이면 방장 승인 필요
- 팀 합치기: 적은 팀 → 많은 팀, 인원 같으면 활동 점수 높은 팀 이름 유지, 변경 시 팝업 1회
- 비밀번호/토큰은 솔트+SHA-256 해시만 저장 (시트에 원문 없음)

## 코드 수정 시
Apps Script 코드를 고치면 **배포 → 배포 관리 → 수정 → 새 버전**으로 다시 배포해야 반영됩니다. (URL은 그대로 유지)
