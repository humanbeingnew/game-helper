/** 9만 에이커 공통 학습 저장소 Worker
 * D1에는 원본 영상/프레임/OCR 원문을 저장하지 않고, 검증된 기기별 집계 통계만 저장합니다.
 */
const JSON_HEADERS = {
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer'
};
const SCREEN_TYPES = ['지도/영지 화면','병종/편성 화면','정보/상세 화면','전투/결과 화면','메뉴/공략 화면','화면 종류 미분류'];
const EMPTY = () => ({schema_version:1,observations:0,sessions:0,corrections:0,screenCounts:{},provisional:{},autoRules:{},userRules:{},transitions:{},lastUpdated:null});
const json = (data, status=200) => new Response(JSON.stringify(data), {status, headers: JSON_HEADERS});
function cleanCountMap(input, allowed=null, maxKeys=3000) {
  const out={}; if(!input || typeof input!=='object' || Array.isArray(input)) return out;
  for(const [key,value] of Object.entries(input).slice(0,maxKeys)) {
    if(typeof key!=='string' || key.length>80) continue;
    const n=Math.max(0,Math.min(1_000_000,Math.floor(Number(value)||0)));
    if(n && (!allowed || allowed.includes(key))) out[key]=n;
  }
  return out;
}
function sanitizeState(s) {
  if(!s || typeof s!=='object' || Array.isArray(s)) throw new Error('invalid state');
  const out=EMPTY();
  for(const k of ['observations','sessions','corrections']) out[k]=Math.max(0,Math.min(1_000_000,Math.floor(Number(s[k])||0)));
  out.screenCounts=cleanCountMap(s.screenCounts,SCREEN_TYPES,20);
  for(const [word,counts] of Object.entries(s.provisional||{}).slice(0,3000)) {
    if(!/^[가-힣a-z0-9]{2,18}$/i.test(word)) continue;
    out.provisional[word]=cleanCountMap(counts,SCREEN_TYPES,SCREEN_TYPES.length);
  }
  for(const [word,rule] of Object.entries(s.userRules||{}).slice(0,3000)) {
    if(!/^[가-힣a-z0-9]{2,18}$/i.test(word) || !rule || typeof rule!=='object' || Array.isArray(rule)) continue;
    out.userRules[word]={counts:cleanCountMap(rule.counts,SCREEN_TYPES,SCREEN_TYPES.length)};
  }
  out.transitions=cleanCountMap(s.transitions,null,3000);
  out.lastUpdated=typeof s.lastUpdated==='string' ? s.lastUpdated.slice(0,40) : null;
  const rules={};
  for(const [word,counts] of Object.entries(out.provisional)) {
    const rows=Object.entries(counts).sort((a,b)=>b[1]-a[1]);
    const total=rows.reduce((n,x)=>n+x[1],0);
    if(rows.length && total>=4 && rows[0][1]/total>=.85) rules[word]={screen:rows[0][0],total,ratio:Number((rows[0][1]/total).toFixed(2))};
  }
  out.autoRules=rules;
  return out;
}
function aggregate(states) {
  const out=EMPTY();
  const add=(target,source)=>{for(const [k,v] of Object.entries(source||{})) target[k]=(target[k]||0)+v;};
  for(const raw of states) {
    let s; try{s=sanitizeState(JSON.parse(raw));}catch{continue;}
    for(const k of ['observations','sessions','corrections']) out[k]+=s[k];
    add(out.screenCounts,s.screenCounts); add(out.transitions,s.transitions);
    for(const [word,counts] of Object.entries(s.provisional)) {out.provisional[word] ||= {};add(out.provisional[word],counts);}
    for(const [word,rule] of Object.entries(s.userRules)) {out.userRules[word] ||= {counts:{}};add(out.userRules[word].counts,rule.counts);}
  }
  for(const [word,counts] of Object.entries(out.provisional)) {
    const rows=Object.entries(counts).sort((a,b)=>b[1]-a[1]), total=rows.reduce((n,x)=>n+x[1],0);
    if(rows.length&&total>=4&&rows[0][1]/total>=.85) out.autoRules[word]={screen:rows[0][0],total,ratio:Number((rows[0][1]/total).toFixed(2))};
  }
  out.lastUpdated=new Date().toISOString();
  return out;
}
async function sharedWithout(env, deviceId) {
  const rows=await env.LEARNING_DB.prepare('SELECT payload FROM device_learning WHERE device_id != ? ORDER BY updated_at DESC LIMIT 2000').bind(deviceId).all();
  return {state:aggregate((rows.results||[]).map(r=>r.payload)),devices:(rows.results||[]).length};
}
async function rateLimit(request, env, action) {
  // Cloudflare가 설정하는 IP 헤더를 해시해 저장하며 원본 IP는 D1에 기록하지 않습니다.
  const ip=request.headers.get('CF-Connecting-IP') || 'unknown';
  const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(ip));
  const ipHash=[...new Uint8Array(digest)].map(x=>x.toString(16).padStart(2,'0')).join('');
  const now=Date.now(), windowMs=10*60*1000, windowStart=Math.floor(now/windowMs)*windowMs;
  const key=`${action}:${ipHash}`;
  const limit=action==='write'?180:1200;
  const row=await env.LEARNING_DB.prepare(`
    INSERT INTO api_rate_limits(bucket_key,window_start,request_count,expires_at)
    VALUES(?,?,1,?)
    ON CONFLICT(bucket_key) DO UPDATE SET
      request_count=CASE WHEN api_rate_limits.window_start < excluded.window_start THEN 1 ELSE api_rate_limits.request_count+1 END,
      window_start=CASE WHEN api_rate_limits.window_start < excluded.window_start THEN excluded.window_start ELSE api_rate_limits.window_start END,
      expires_at=excluded.expires_at
    RETURNING request_count
  `).bind(key,windowStart,now+24*60*60*1000).first();
  if(row?.request_count===1) await env.LEARNING_DB.prepare('DELETE FROM api_rate_limits WHERE expires_at < ?').bind(now).run();
  return (row?.request_count||0)<=limit;
}
function isSameOrigin(request, url) {
  const origin=request.headers.get('Origin');
  if(origin && origin!==url.origin) return false;
  const fetchSite=request.headers.get('Sec-Fetch-Site');
  if(fetchSite && fetchSite!=='same-origin' && fetchSite!=='none') return false;
  return true;
}
export default {
  async fetch(request, env) {
    const url=new URL(request.url);
    if(url.pathname.startsWith('/api/')) {
      if(url.pathname==='/api/status' && request.method==='GET') return json({service:'9만 에이커 공통 학습 분석실',version:'6.1.0',status:'정상 작동',runtime:'Cloudflare Workers + D1',sharedLearning:!!env.LEARNING_DB,storage:env.LEARNING_DB?'Cloudflare D1 공통 저장소':'D1 설정 필요',storesOriginalVideo:false,security:'origin-check+validation+rate-limit'});
      if(url.pathname==='/api/learning/shared' && request.method==='GET') {
        if(!env.LEARNING_DB) return json({error:'D1_NOT_CONFIGURED',message:'Cloudflare D1 데이터베이스 연결이 필요합니다.'},503);
        if(!isSameOrigin(request,url)) return json({error:'CROSS_ORIGIN_BLOCKED'},403);
        const deviceId=url.searchParams.get('device_id')||'';
        if(!/^[a-f0-9-]{20,80}$/i.test(deviceId)) return json({error:'INVALID_DEVICE_ID'},400);
        if(!await rateLimit(request,env,'read')) return json({error:'RATE_LIMITED',message:'요청이 너무 많습니다. 잠시 후 다시 시도해 주세요.'},429);
        const shared=await sharedWithout(env,deviceId);
        return json({shared_state:shared.state,contributing_devices:shared.devices});
      }
      if(url.pathname==='/api/learning/sync' && request.method==='POST') {
        if(!env.LEARNING_DB) return json({error:'D1_NOT_CONFIGURED',message:'Cloudflare D1 데이터베이스 연결이 필요합니다.'},503);
        if(!isSameOrigin(request,url)) return json({error:'CROSS_ORIGIN_BLOCKED'},403);
        if(!(request.headers.get('Content-Type')||'').toLowerCase().includes('application/json')) return json({error:'JSON_REQUIRED'},415);
        const contentLength=Number(request.headers.get('Content-Length')||0);
        if(contentLength>300_000) return json({error:'REQUEST_TOO_LARGE'},413);
        if(!await rateLimit(request,env,'write')) return json({error:'RATE_LIMITED',message:'저장 요청이 너무 많습니다. 잠시 후 다시 시도해 주세요.'},429);
        let raw; try{raw=await request.text();}catch{return json({error:'INVALID_BODY'},400);}
        if(new TextEncoder().encode(raw).byteLength>300_000) return json({error:'REQUEST_TOO_LARGE'},413);
        let body; try{body=JSON.parse(raw);}catch{return json({error:'INVALID_JSON'},400);}
        const deviceId=body?.device_id||'';
        if(!/^[a-f0-9-]{20,80}$/i.test(deviceId)) return json({error:'INVALID_DEVICE_ID'},400);
        let state; try{state=sanitizeState(body.learning_state);}catch{return json({error:'INVALID_LEARNING_STATE'},400);}
        const payload=JSON.stringify(state);
        if(payload.length>250_000) return json({error:'STATE_TOO_LARGE'},413);
        const parsedClientTime=Date.parse(state.lastUpdated||'');
        const now=Date.now();
        const updatedAt=new Date(Number.isFinite(parsedClientTime)&&parsedClientTime<=now+300_000?Math.min(parsedClientTime,now):now).toISOString();
        await env.LEARNING_DB.prepare(`INSERT INTO device_learning(device_id,payload,updated_at) VALUES(?,?,?)
          ON CONFLICT(device_id) DO UPDATE SET payload=excluded.payload,updated_at=excluded.updated_at
          WHERE excluded.updated_at >= device_learning.updated_at`).bind(deviceId,payload,updatedAt).run();
        const shared=await sharedWithout(env,deviceId);
        return json({ok:true,shared_state:shared.state,contributing_devices:shared.devices});
      }
      return json({error:'NOT_FOUND'},404);
    }
    return env.ASSETS.fetch(request);
  }
};
