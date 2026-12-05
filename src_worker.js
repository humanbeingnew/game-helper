/**
 * 9만 에이커 AI 게임 분석 웹페이지
 * Cloudflare Workers 정적 자산 전달 Worker
 *
 * 게임 화면 캡처와 OCR은 사용자의 브라우저에서 실행됩니다.
 * 이 Worker는 웹페이지 파일만 전달하며 원본 게임 화면을 수집하지 않습니다.
 */
export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // 배포 상태 확인용 주소
    if (url.pathname === "/api/status") {
      return Response.json({
        service: "9만 에이커 인공지능 게임 분석실",
        version: "4.0.0",
        status: "정상 작동",
        runtime: "Cloudflare Workers",
        screenAnalysis: "브라우저에서 실행",
        recordedVideoAnalysis: true,
        adaptiveLearning: "브라우저 로컬 저장소",
        uploadsOriginalVideo: false
      }, {
        headers: {
          "Cache-Control": "no-store",
          "Access-Control-Allow-Origin": "*"
        }
      });
    }

    // 나머지 요청은 Worker에 연결된 정적 자산(public/)으로 전달
    return env.ASSETS.fetch(request);
  }
};
