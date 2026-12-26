'use strict'
const fs = require('node:fs')
const path = require('node:path')
const {randomUUID} = require('node:crypto')
const {createInterface} = require('node:readline')
const pending = new Map()
const transfers = new Map()
const ttl = 600000
const wrongRoot = '仓库已变更，请刷新 / Repository changed. Refresh first.'
let cached

function identify(root) {
  if (typeof root !== 'string' || !path.isAbsolute(root)) throw Error('Select a folder / 请先选择仓库')
  const stat = fs.lstatSync(root,{bigint:true})
  if (!stat.isDirectory() || stat.isSymbolicLink() || path.parse(root).root===root)
    throw Error('请选择普通子目录 / Select a regular folder')
  return {root:fs.realpathSync(root),key:String(stat.dev)+':'+String(stat.ino)}
}

function checkPart(s) {
  if (typeof s !== 'string' || !s.trim() || s.trim()!==s || s.startsWith('.') || s.endsWith('.') ||
      /[\\/:*?"<>|\x00-\x1f]/u.test(s) || /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(s))
    throw Error('无效分类或短名 / Invalid category or slug')
  return s
}

function syncStatus(root) {
  try {
    const file = path.join(root,'.fa-sync.json'), stat = fs.lstatSync(file)
    if (!stat.isFile() || stat.nlink!==1 || stat.size>1048576) return null
    const data = JSON.parse(fs.readFileSync(file,'utf8'))
    const run=data.lastRun
    if (!run || !['claude','codex'].includes(run.target)) return null
    return [run.target,run.mode,run.status,run.finishedAt].join(' · ').slice(0,180)
  } catch { return null }
}

async function dispatch(method,params) {
  const {config,args={}} = params
  if (method==='bind') return identify(params.selected)
  const current = identify(config?.root)
  if(current.root!==config.root || current.key!==config.key) throw Error(wrongRoot)
  const {root,key} = current
  const {openRepo} = await import('./core/index.mjs')
  const repo = openRepo(root)
  const {op} = args
  if (method==='complete') {
    const {complete}=await import('./completion.mjs')
    if (!cached || cached.root!==root || cached.key!==key || Date.now()-cached.at>1200)
      cached={root,key,at:Date.now(),docs:await repo.list()}
    return {items:complete(cached.docs,args.query,{prefix:args.prefix})}
  }
  if (method==='capture') {
    const {title,category,slug,body}=args
    checkPart(category); checkPart(slug)
    if (typeof title!=='string'||!title.trim()||typeof body!=='string'||!body.trim()) throw Error('缺少标题或正文 / Missing title or text')
    const token=randomUUID()
    if (pending.size>=32) pending.delete(pending.keys().next().value)
    const preview={title,category,slug,body,token,folder:path.basename(root)}
    pending.set(token,{preview,root,key,expires:Date.now()+ttl})
    return preview
  }
  if(method==='confirm'){
    const row=pending.get(args.token)
    pending.delete(args.token)
    if(!row || row.expires<Date.now() || row.root!==root || row.key!==key)
      throw Error('收录预览已失效 / Preview expired')
    if(args.action==='cancel') return {cancelled:true}
    if(args.action!=='save') throw Error('Invalid action')
    const {title,category,slug,body}=row.preview
    const frontmatter={title,category,slug,tags:[],description:'',variables:[],pinned:false}
    cached=null
    return repo.write({ref:{category,slug},relativePath:category+'/'+slug+'.md',frontmatter,body},{mode:'create'})
  }
  if(method!=='ui') throw Error('Invalid method')
  if(op==='list'||op==='refresh'){
    cached=null
    const documents=await repo.list()
    const categories=fs.readdirSync(root,{withFileTypes:true}).filter(x=>x.isDirectory()&&!x.name.startsWith('.')&&!x.isSymbolicLink()).map(x=>x.name)
    const {issues}=await repo.validate()
    return {root,documents,categories,issues,sync:syncStatus(root)}
  }
  if(op==='export')return {bundle:await repo.exportAll()}
  if(op==='preview')return {preview:await repo.previewImport(args.bundle)}
  if(args.expectedRoot!==root) throw Error(wrongRoot)
  cached=null
  if(op==='category'){
    fs.mkdirSync(path.join(root,checkPart(args.category)))
    return {created:true}
  }
  if(op==='save'){
    const {frontmatter,body}=args.document
    const category=checkPart(frontmatter.category),slug=checkPart(frontmatter.slug)
    const doc={frontmatter,body,ref:{category,slug},relativePath:category+'/'+slug+'.md'}
    return repo.write(doc,args.revision?{mode:'update',expectedRevision:args.revision}:{mode:'create'})
  }
  if(op==='remove'){
    if(!args.revision)throw Error('Missing revision')
    await repo.remove(args.ref,{expectedRevision:args.revision})
    return {removed:true}
  }
  if(op==='import')return repo.applyImport(args.bundle,args.preview)
  throw Error('Unknown operation')
}

// Keep each JSON-RPC frame below Cindy's limits, including escaped UTF-8.
async function handle(method,p){
  const now=Date.now()
  for(const map of [transfers,pending])for(const [k,v] of map)if(v.expires<now)map.delete(k)
  if(method==='part'||method==='readPart'){
    const id=p.id, row=transfers.get(id)
    if(method==='readPart'){
      if(!row?.out)throw Error('Expired output')
      const chunk=row.out.shift()
      if(!row.out.length)transfers.delete(id)
      return {chunk,more:row.out.length>0}
    }
    if(!id||row?.out||transfers.size>16)throw Error('Invalid input')
    const text=(row?.text||'')+p.chunk
    if(text.length>16777216)throw Error('Input too large')
    if(!p.last){transfers.set(id,{text,expires:now+60000});return {accepted:true}}
    transfers.delete(id)
    const input=JSON.parse(text)
    return handle(input.method,input.params)
  }
  const data=await dispatch(method,p)
  const json=JSON.stringify(data??{})
  if(json.length<72000)return {data:data??{}}
  if(json.length>16777216 || transfers.size>16)throw Error('Result too large')
  const id=randomUUID(),out=[]
  for(let i=0;i<json.length;i+=72000)out.push(json.slice(i,i+72000))
  transfers.set(id,{out,expires:now+60000})
  return {transfer:id}
}
async function serve(){
  const rl=createInterface({input:process.stdin,crlfDelay:Infinity})
  for await(const line of rl){
    let req,result
    try{req=JSON.parse(line);result=await handle(req.method,req.params)}
    catch(e){result={failure:String(e.message||e).slice(0,800)}}
    process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:req?.id??null,result})+'\n')
  }
}
serve().catch(()=>{process.exitCode=1})

