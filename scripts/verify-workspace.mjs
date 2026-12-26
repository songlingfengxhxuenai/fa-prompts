import {readFileSync,readdirSync} from 'node:fs'
import {spawnSync} from 'node:child_process'
import {fileURLToPath} from 'node:url'
import assert from 'node:assert/strict'
const root=new URL('../',import.meta.url)
const read=name=>readFileSync(new URL(name,root))
const plugin='packages/cindy/plugin/'
const ghost=JSON.parse(read(plugin+'ghost.json'))
assert.equal(ghost.schemaVersion,3)
assert.equal(ghost.id,'fa-prompts')
assert.deepEqual(read(plugin+'node/core/index.mjs'),read('packages/core/src/index.mjs'))
assert.deepEqual(read(plugin+ghost.icon),read('design/icons/fa.webp'))
assert.ok(read(plugin+ghost.icon).length<=180*1024)
for(const lang of ['en','zh-CN'])assert.ok(JSON.parse(read(plugin+ghost.locales[lang])).name)
const tools=ghost.mcpApps.ui.tools
assert.deepEqual(Object.keys(tools).filter(k=>tools[k].visibility.includes('model')),['fa_capture'])
assert.equal(ghost.mcpApps.host.contributions.filter(c=>c.position==='composer.completion').length,1)
for(const {file} of ghost.mcpApps.ui.resources){
 const html=read(plugin+file).toString()
 assert.ok(!html.includes('save_record') && !html.includes('startForm('),'Unexpected scaffold page')
 assert.ok(!/\.sendMessage\s*\(|https?:\/\/(?!www\.w3\.org)/.test(html))
 for(const match of html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)){
   const p=spawnSync(process.execPath,['--check','--input-type=module'],{input:match[1]})
   assert.equal(p.status,0,p.stderr.toString())
 }
}
let count=0
for(const name of readdirSync(new URL('packages/',root),{recursive:true})){
 if(!/\.(mjs|cjs|js)$/.test(name))continue
 const file=fileURLToPath(new URL('packages/'+name.replaceAll('\\','/'),root))
 const proc=spawnSync(process.execPath,['--check',file])
 assert.equal(proc.status,0,proc.stderr.toString())
 count++
}
console.log('FA: verified '+count+' JS files, inline scripts, shared Core, locale resources, permissions and icon.')

