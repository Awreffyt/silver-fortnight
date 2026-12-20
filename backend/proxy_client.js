// proxy_client.js — 玩家端零配置后端客户端
// 玩家只输入昵称+密码。令牌只在服务端环境变量里，前端不接触。
const BASE = (typeof window !== 'undefined' && window.__NOVA_API_BASE__) || '';
const USERS = 'nova_local_users';
const SESSION = 'nova_local_session';
const SCORES = 'nova_local_scores';

function read(k){ try { return JSON.parse(localStorage.getItem(k)||'{}'); } catch(_) { return {}; } }
function write(k,v){ try { localStorage.setItem(k,JSON.stringify(v)); } catch(_) {} }
function hash(s){ let h=0; for(let i=0;i<s.length;i++){h=(h<<5)-h+s.charCodeAt(i)|0;} return (h>>>0).toString(16).padStart(8,'0'); }
async function post(path,obj){
  if(!BASE) return null;
  try{
    const r=await fetch(BASE+path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(obj)});
    return await r.json();
  }catch(_){ return null; }
}
async function get(path){
  if(!BASE) return null;
  try{ const r=await fetch(BASE+path); return await r.json(); }catch(_){ return null; }
}
const client = {
  async register(username,password){
    const r=await post('/api/register',{username,password});
    if(r) return r;
    const u=read(USERS);
    if(u[username]) return {ok:false,error:'user exists'};
    const salt=String(Date.now())+Math.random().toString(36).slice(2);
    u[username]={username,salt,passHash:hash(salt+'|'+password),createdAt:Date.now(),lastLoginAt:0,status:'active'};
    write(USERS,u);
    return {ok:true,user:{username}};
  },
  async login(username,password){
    const r=await post('/api/login',{username,password,ua:navigator.userAgent.slice(0,200)});
    if(r) { if(r.ok) write(SESSION,{user:username,token:r.token,expires:Date.now()+7*86400000}); return r; }
    const u=read(USERS);const rec=u[username];
    if(!rec||rec.passHash!==hash(rec.salt+'|'+password)) return {ok:false,error:'invalid credentials'};
    rec.lastLoginAt=Date.now();write(USERS,u);
    const token=String(Date.now())+Math.random().toString(36).slice(2);
    write(SESSION,{user:username,token,expires:Date.now()+7*86400000});
    return {ok:true,user:{username},token};
  },
  currentUser(){ const s=read(SESSION); return s.expires>Date.now()?s.user:null; },
  async logout(){ write(SESSION,{}); return {ok:true}; },
  async save(playerId,data){
    const user=this.currentUser()||'guest';
    const r=await post('/api/save',{user,playerId,data});
    if(r) return r;
    const k=read(SCORES);k['save:'+user+':'+playerId]={...data,_ts:Date.now()};write(SCORES,k);
    return {ok:true,local:true};
  },
  async score(playerId,score,level=''){
    const user=this.currentUser()||'guest';
    const r=await post('/api/score',{user,playerId,score,level});
    if(r) return r;
    const k=read(SCORES);k['score:'+Date.now()]={playerId:user,score:Number(score)||0,level,ts:Date.now()};write(SCORES,k);
    return {ok:true,local:true};
  },
  async leaderboard(){
    const r=await get('/api/leaderboard');
    if(r) return r;
    const k=read(SCORES);
    const rows=Object.keys(k).filter(x=>x.startsWith('score:')).map(x=>k[x]).sort((a,b)=>b.score-a.score);
    return {ok:true,rows,local:true};
  },
};
export default client;
