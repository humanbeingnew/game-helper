/** 9만 에이커 공통 학습 저장소 Worker
 * D1에는 원본 영상/프레임/OCR 원문을 저장하지 않고, 기기별 집계 학습 통계만 저장합니다.
 */
const JSON_HEADERS = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' };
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
    if(!/^[가-힣a-z0-9]{2,18}$/i.test(word) || !rule || typeof rule!=='object') continue;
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
  return aggregate((rows.results||[]).map(r=>r.payload));
}
export default {
  async fetch(request, env) {
    const url=new URL(request.url);
    if(url.pathname.startsWith('/api/')) {
      if(url.pathname==='/api/status') return json({service:'9만 에이커 공통 학습 분석실',version:'6.0.0',status:'정상 작동',runtime:'Cloudflare Workers + D1',sharedLearning:!!env.LEARNING_DB,storage:env.LEARNING_DB?'Cloudflare D1 공통 저장소':'D1 설정 필요',storesOriginalVideo:false});
      if(url.pathname==='/api/learning/shared' && request.method==='GET') {
        if(!env.LEARNING_DB) return json({error:'D1_NOT_CONFIGURED',message:'Cloudflare D1 데이터베이스 연결이 필요합니다.'},503);
        const deviceId=url.searchParams.get('device_id')||'';
        if(!/^[a-f0-9-]{20,80}$/i.test(deviceId)) return json({error:'INVALID_DEVICE_ID'},400);
        return json({shared_state:await sharedWithout(env,deviceId)});
      }
      if(url.pathname==='/api/learning/sync' && request.method==='POST') {
        if(!env.LEARNING_DB) return json({error:'D1_NOT_CONFIGURED',message:'Cloudflare D1 데이터베이스 연결이 필요합니다.'},503);
        let body; try{body=await request.json();}catch{return json({error:'INVALID_JSON'},400);}
        const deviceId=body?.device_id||'';
        if(!/^[a-f0-9-]{20,80}$/i.test(deviceId)) return json({error:'INVALID_DEVICE_ID'},400);
        let state; try{state=sanitizeState(body.learning_state);}catch{return json({error:'INVALID_LEARNING_STATE'},400);}
        const payload=JSON.stringify(state);
        if(payload.length>250_000) return json({error:'STATE_TOO_LARGE'},413);
        await env.LEARNING_DB.prepare(`INSERT INTO device_learning(device_id,payload,updated_at) VALUES(?,?,?) ON CONFLICT(device_id) DO UPDATE SET payload=excluded.payload,updated_at=excluded.updated_at`).bind(deviceId,payload,new Date().toISOString()).run();
        return json({ok:true,shared_state:await sharedWithout(env,deviceId)});
      }
      return json({error:'NOT_FOUND'},404);
    }
    return env.ASSETS.fetch(request);
  }
};
