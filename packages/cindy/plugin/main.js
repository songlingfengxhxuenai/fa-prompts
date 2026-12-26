// Sandbox entry. Only the system picker can establish a repository identity.
const locationFile = {root:'data',path:'repository.json'}
const blank = () => ({root:null,documents:[],categories:[],issues:[],sync:null})
const DEFAULT_PREFIX = 'fa'
const PREFIX_RE = /^[a-z0-9_-]{1,16}$/
let binding

function normalizePrefix(value){
  const raw=typeof value==='string'?value.trim().replace(/^\/+/,'').toLowerCase():''
  return PREFIX_RE.test(raw)?raw:DEFAULT_PREFIX
}
async function readKv(){
  if(typeof fetch!=='function')return {}
  try{
    const res=await fetch('/kv')
    if(!res||res.ok===false)return {}
    const data=await res.json()
    return data&&typeof data==='object'&&!Array.isArray(data)?data:{}
  }catch{return {}}
}
async function currentPrefix(){return normalizePrefix((await readKv()).prefix)}
async function savePrefix(value){
  if(typeof fetch!=='function')throw Error('设置不可用 / Settings unavailable')
  const raw=typeof value==='string'?value.trim().replace(/^\/+/,'').toLowerCase():''
  if(!PREFIX_RE.test(raw))throw Error('前缀只能包含 1–16 位字母、数字、- 或 _ / Prefix must be 1–16 letters, digits, - or _')
  const res=await fetch('/kv',{method:'PUT',body:JSON.stringify({...await readKv(),prefix:raw})})
  if(!res||res.ok===false)throw Error('无法保存前缀 / Could not save the prefix')
  return raw
}
async function readBinding(){
  if (!binding) binding = cindy.fs({...locationFile,op:'read'}).then(r=>r.ok?JSON.parse(r.content):null)
  return binding
}
async function rpc(method,params){
  const reply=await cindy.node.request({method,params})
  if (!reply.ok) throw Error(reply.message||'Node unavailable')
  if (reply.result?.failure) throw Error(reply.result.failure)
  return reply.result
}
let sequence=0
async function request(method,params) {
  const input=JSON.stringify({method,params})
  let reply
  if(input.length<=30000) reply=await rpc(method,params)
  else {
    const id=Date.now()+'-'+(++sequence)
    for(let i=0;i<input.length;i+=30000)
      reply=await rpc('part',{id,chunk:input.slice(i,i+30000),last:i+30000>=input.length})
  }
  if(!reply.transfer)return reply.data
  let json='',part
  do {
    part=await rpc('readPart',{id:reply.transfer})
    json+=part.chunk
  } while(part.more)
  return JSON.parse(json)
}

async function run(msg){
  const args=msg.args||{}
  if(msg.tool==='fa_ui' && args.op==='set-prefix')return {prefix:await savePrefix(args.prefix)}
  const completion=msg.tool==='fa_complete'
  const prefix=await currentPrefix()
  if(completion && (args.trigger!=='/' || !String(args.query??'').toLowerCase().startsWith(prefix)))return {items:[]}
  if(msg.tool==='fa_ui' && args.op==='pick'){
    const picked=await cindy.pick({mode:'directory',title:'FA · 选择提示词仓 / Choose folder',callId:msg.callId})
    if(!picked.ok)throw Error(picked.message||'已取消 / Cancelled')
    const selected=await request('bind',{selected:picked.path})
    const saved=await cindy.fs({...locationFile,op:'write',content:JSON.stringify(selected)})
    if(!saved.ok)throw Error(saved.message||'Cannot save selection')
    binding=Promise.resolve(selected)
    return {...await request('ui',{config:selected,args:{op:'list'}}),prefix}
  }
  const config=await readBinding()
  if(!config){
    if(completion)return {items:[]}
    if(msg.tool==='fa_ui' && ['list','refresh'].includes(args.op))return {...blank(),prefix}
    throw Error('请先从 FA 面板选择仓库 / Select a folder in FA first.')
  }
  const method={fa_complete:'complete',fa_ui:'ui',fa_capture:'capture',fa_confirm:'confirm'}[msg.tool]
  if(!method)throw Error('Unknown tool')
  const result=await request(method,{config,args:completion?{...args,prefix}:args})
  if(msg.tool==='fa_ui' && (args.op==='list'||args.op==='refresh'))return {...result,prefix}
  return result
}

cindy.onHostMessage(async msg=>{
  if(msg.type!=='tool-call')return
  let result
  try{
    const structuredContent=await run(msg)
    const text=msg.tool==='fa_capture'?'请在预览中核对并确认收录 / Review and confirm in the preview.':'FA'
    result={content:[{type:'text',text}],...(msg.tool==='fa_capture'
      ? {_meta:{preview:structuredContent}} : {structuredContent})}
  }catch(e){
    result=msg.tool==='fa_complete'?{content:[],structuredContent:{items:[]}}:
      {isError:true,content:[{type:'text',text:String(e.message||e)}]}
  }
  await cindy.send({type:'tool-result',callId:msg.callId,ok:true,result})
})
