# 9만 에이커 AI 분석실 — Cloudflare Workers 전용

이 프로젝트는 **Cloudflare Pages가 아니라 Cloudflare Workers**로 배포하도록 구성되어 있습니다.

## 구성
- `public/index.html`: 한국어 웹페이지
- `src_worker.js`: Cloudflare Worker 진입점
- `wrangler.jsonc`: Workers 배포 설정
- `package.json`: 로컬 실행 및 배포 명령

게임 화면 캡처, 화면 변화 감지, OCR은 사용자의 브라우저에서 실행됩니다.
Worker는 웹페이지 파일을 전달하고 `/api/status` 상태 확인 응답을 제공합니다.
원본 게임 화면이나 녹화 영상은 Worker로 전송하지 않습니다.

## GitHub에 올리기
1. 압축을 풀고 파일 전체를 GitHub 저장소의 최상위에 올립니다.
2. Cloudflare 대시보드에서 **Workers & Pages → Create → Worker** 경로로 Worker를 만듭니다.
3. GitHub 연동을 사용하는 경우, Workers의 GitHub 연동/빌드 설정에서 이 저장소를 선택합니다.
4. 배포 명령은 `npx wrangler deploy`를 사용합니다.
5. Wrangler 설정 파일은 저장소 최상위의 `wrangler.jsonc`입니다.

## 로컬 실행
Node.js가 설치된 환경에서 프로젝트 폴더를 열고 실행합니다.

```bash
npm install
npm run dev
```

## 배포
```bash
npm install
npm run deploy
```

배포 후 `https://배포된-worker주소/api/status`에 접속하면 상태 확인 JSON이 표시됩니다.
기본 주소에 접속하면 한국어 분석 웹페이지가 표시됩니다.

## Cloudflare 설정 참고
- Pages 프로젝트가 아닙니다. **Workers**로 배포해야 합니다.
- 별도 빌드 과정이 없으므로 빌드 명령은 필요하지 않습니다.
- 정적 파일 디렉터리는 `public`입니다.
- `wrangler.jsonc`의 `assets.binding`이 `ASSETS`로 설정되어 있습니다.
- `run_worker_first`는 `/api/*` 요청만 Worker 코드에서 처리하고 나머지는 정적 자산으로 제공합니다.

## 사용 시 주의
- 화면 공유는 HTTPS에서 사용자가 직접 허용해야 합니다.
- OCR 라이브러리와 한국어/영어 학습 데이터는 외부 CDN에서 내려받으므로 최초 사용 시 인터넷 연결이 필요합니다.
- 브라우저 최소화, 절전, 화면 공유 중단 시 분석이 제한될 수 있습니다.
- 현재 버전은 화면 변화 및 OCR 수집 시제품입니다. 게임의 자원·병력·건설·전투 의미 판독과 전략 자동 평가는 추가 개발 대상입니다.
