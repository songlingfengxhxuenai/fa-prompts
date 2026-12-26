// End-to-end check with a disposable repository and a synthetic home directory.
import {spawnSync} from 'node:child_process'
import {copyFileSync, existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {fileURLToPath} from 'node:url'
import path from 'node:path'
import assert from 'node:assert/strict'
import {openRepo} from '../packages/core/src/index.mjs'
import {complete} from '../packages/cindy/plugin/node/completion.mjs'

const base=fileURLToPath(new URL('../',import.meta.url))
mkdirSync(path.join(base,'tmp'),{recursive:true})
const home=mkdtempSync(path.join(base,'tmp','accept-'))
const root=path.join(home,'仓库')
const env={...process.env,HOME:home,USERPROFILE:home,TMP:home,TEMP:home,TMPDIR:home,
 XDG_CONFIG_HOME:home,APPDATA:home,LOCALAPPDATA:home,
 CODEX_HOME:path.join(home,'.codex'),CLAUDE_CONFIG_DIR:path.join(home,'.claude')}
delete env.FA_PROMPTS_ROOT
const bin=(pkg,args,input='')=>{
 const p=spawnSync(process.execPath,[path.join(base,'packages',pkg,'src/bin.mjs'),'--root',root,...args],{encoding:'utf8',cwd:home,env,input,timeout:12000})
 assert.ifError(p.error)
 return p
}
const cli=(...args)=>{
 const p=bin('cli',args)
 assert.equal(p.status,0,p.stderr+' '+p.stdout)
 return p.stdout
}
let count=0
function check(title,value){assert.ok(value,title);console.log(++count,title)}
try{
 // Keep the Unicode repository path intact on Windows versions of Node 22
 // where recursive cpSync can reinterpret a UTF-8 destination as ANSI.
 const fixtures = path.join(base,'examples/library')
 for (const category of readdirSync(fixtures)) {
   mkdirSync(path.join(root,category),{recursive:true})
   for (const name of readdirSync(path.join(fixtures,category))) {
     copyFileSync(path.join(fixtures,category,name),path.join(root,category,name))
   }
 }
 const docs=await openRepo(root).list()
 check('中文仓与索引',docs.length===3 && cli('validate').includes('3'))
 check('检索',cli('search','精简').includes('shorten'))
 check('变量合并',cli('render','写作/brief','--var','读者=作者','--var','字数=80').split('作者').length===3)
 check('漏填拦截',bin('cli',['render','写作/brief']).status!==0)
 const json=path.join(home,'export.json')
 cli('export','--out',json)
 const data=JSON.parse(readFileSync(json,'utf8'))
 check('带版本导出',data.version===1 && data.prompts.length===3)
 const source=path.join(root,'写作','shorten.md')
 const current=readFileSync(source,'utf8')+'追加测试内容'
 writeFileSync(source,current)
 const preview=cli('import',json,'--json')
 check('导入预览',preview.includes('shorten') && readFileSync(source,'utf8')===current)
 cli('import',json,'--apply')
 check('导入保留冲突',readFileSync(source,'utf8')===current)
 check('补全置顶与模板排除',complete(docs,'fa:').length===2 && complete(docs,'fa')[0].label.startsWith('★'))
 check('中文分类与关键词',complete(docs,'fa：写作').length===1 && complete(docs,'fa审查').length===1)
 const req=(id,method,params={})=>({jsonrpc:'2.0',id,method,params})
 const start=[req(1,'initialize',{protocolVersion:'2025-06-18',capabilities:{},clientInfo:{name:'test',version:'1'}}),req(undefined,'notifications/initialized')]
 function mcp(msg){
   const p=bin('mcp',[],[...start,...msg].map(x=>JSON.stringify(x)).join('\n')+'\n')
   assert.equal(p.status,0,p.stderr)
   return p.stdout.trim().split('\n').map(x=>JSON.parse(x))
 }
 const [hello,list]=mcp([req(2,'prompts/list')])
 check('MCP 初始化及列表',hello.result.capabilities.prompts && list.result.prompts.length===3)
 const {name}=list.result.prompts.find(p=>p.arguments?.length===2)
 const [,get,missing]=mcp([req(2,'prompts/get',{name,arguments:{arg_0:'编辑',arg_1:'60'}}),req(3,'prompts/get',{name})])
 check('MCP 参数渲染',get.result.messages[0].role==='user' && get.result.messages[0].content.text.includes('编辑'))
 check('MCP 参数报错',missing.error.code===-32602)
 for(const [client,rel] of [['claude','.claude/commands/fa/写作/shorten.md'],['codex','.codex/prompts/fa-写作-shorten.md']]){
   const target=path.join(home,rel)
   const run=(...extra)=>['sync',client,'--home',home,...extra]
   cli(...run())
   check(client+' 只预览',!existsSync(target))
   cli(...run('--apply'))
   const content=readFileSync(target,'utf8')
   cli(...run('--apply'))
   check(client+' 幂等',content.includes('追加测试内容') && readFileSync(target,'utf8')===content)
   writeFileSync(target,'用户修改')
   const result=bin('cli',run('--apply','--json'))
   check(client+' 保留用户修改',readFileSync(target,'utf8')==='用户修改' && /conflict/i.test(result.stdout+result.stderr))
 }
 console.log(count+' cases passed')
} finally {rmSync(home,{recursive:true,force:true})}

