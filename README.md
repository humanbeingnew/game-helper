# 9만 에이커 화면 분석 도구 — v6.1 보안·공통 학습 개선

## 변경 사항
- 여러 기기의 기기별 학습 통계를 D1에서 합산합니다. 각 기기는 자기 기기의 집계만 업로드하고, 다른 기기의 집계는 읽기 전용으로 받아 합칩니다.
- 공통 학습 응답에 참여 중인 다른 기기 수(`contributing_devices`)를 추가했습니다.
- 화면 분석 중 잦은 저장 요청을 줄이기 위해 자동 동기화 대기 시간을 10초로 조정했습니다. 저장 중 추가 변경이 발생하면 후속 동기화를 예약합니다.
- API에 동일 출처 확인, JSON 형식 검사, 요청 크기 제한, 입력값 정리, IP 해시 기반 요청 제한을 추가했습니다.
- 요청 제한용 IP는 SHA-256 해시만 D1에 저장하며 원본 IP 주소는 저장하지 않습니다. 오래된 제한 기록은 자동 정리합니다.
- 같은 기기에서 늦게 도착한 오래된 스냅샷이 최신 데이터를 덮어쓰지 않도록 `lastUpdated` 시각을 비교합니다.
- 원본 영상, 프레임 이미지, OCR 원문은 계속 서버로 전송하지 않습니다.

## 기존 D1 데이터베이스에 추가할 작업
기존 `device_learning` 테이블은 그대로 둡니다. 새 요청 제한 테이블만 추가로 생성해야 합니다.

Cloudflare 대시보드 → D1 → `9man-acres-shared-learning` → Console에서 아래 SQL을 한 번 실행하세요.

```sql
CREATE TABLE IF NOT EXISTS api_rate_limits (
  bucket_key TEXT PRIMARY KEY,
  window_start INTEGER NOT NULL,
  request_count INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_api_rate_limits_expires_at
ON api_rate_limits(expires_at);
```

동일한 SQL은 `migrations/0002_api_rate_limits.sql`에도 들어 있습니다.

## GitHub 반영 방법
이 업데이트 파일을 기존 저장소의 같은 경로에 덮어씁니다.
- `src_worker.js`
- `public/index.html`
- `migrations/0002_api_rate_limits.sql` (새 파일)
- `package.json`
- `README.md`

**중요:** 기존 저장소의 `wrangler.jsonc`는 이번 업데이트 묶음에서 제외했습니다. 이미 설정한 실제 D1 `database_id`와 `LEARNING_DB` 바인딩을 유지하세요. v6 ZIP의 이전 `wrangler.jsonc`로 덮어쓰지 마세요.

GitHub에 커밋하면 연결된 Cloudflare Workers가 자동 배포됩니다. 배포 후 `/api/status`에서 버전 `6.1.0`을 확인하세요.

## 보안의 범위와 한계
이 버전은 브라우저의 교차 출처 요청, 과도한 요청, 비정상 입력을 줄이는 방어층을 추가합니다. 하지만 공개 URL을 사용하는 익명 공용 서비스이므로 사용자 계정 인증이나 완전한 쓰기 권한 통제를 제공하는 것은 아닙니다. IP를 바꾸는 공격이나 자동화된 악성 입력을 완전히 막지는 못합니다. 더 강한 공개 운영 보안이 필요하면 Cloudflare Turnstile 또는 Cloudflare Access 같은 별도 인증을 추가해야 합니다.

요청 제한은 IP 단위이므로 학교·가정 등 같은 공인 IP를 공유하는 많은 사용자가 동시에 접속하면 제한에 걸릴 수 있습니다. 이 경우 제한 수치를 조정할 수 있습니다.

## 여러 기기 데이터 통합 방식
- 각 브라우저는 익명 `device_id`로 자기 기기의 집계 스냅샷 한 개를 유지합니다.
- Worker는 다른 기기의 스냅샷을 읽어 관찰 수, 화면별 카운트, 단어별 화면 분류 카운트, 전환 카운트, 사용자 교정 카운트를 합산합니다.
- 공통 합산 결과를 각 기기가 다시 업로드하지 않으므로 기기 간 재합산으로 인한 반복 중복은 방지됩니다.
- 동일한 백업 데이터를 여러 기기에 각각 가져오면 각 기기의 데이터로 간주되어 중복 집계될 수 있습니다.
- 이 기능은 집계 통계의 합산이지 딥러닝 모델 훈련은 아닙니다.
