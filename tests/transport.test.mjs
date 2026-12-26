import { request } from 'node:http';
import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { serveHttp } from '../packages/mcp/src/http.mjs';
import { openRepo, render, templateSpecs } from '../packages/core/src/index.mjs';

test('Starter library, command prefix and literal defaults', async () => {
  const repo = openRepo('examples/starter');
  assert.deepEqual(await repo.validate(), {ok: true, promptCount: 7, issues: []});
  for (const text of ['/p:rs', '润色', 'editing']) {
    assert.equal((await repo.search({ text, prefix: 'p' })).items[0].ref.slug, '润色');
  }
  assert.equal(render('{{a:https://example.org}} {{a}}'), 'https://example.org https://example.org');
  assert.match(render('{{DATE}}'), /^\d{4}-\d{2}-\d{2}$/);
  assert.throws(() => render('{{HOME}}'));
  assert.equal(templateSpecs('{{x:aaa}}', [{name:'x',defaultValue:'bbb'}])[0].defaultValue,'aaa');
  assert.equal(render('{{x:aaa}}', {x:'{{DATE}}'}), '{{DATE}}');
});

test('Loopback MCP rejects untrusted hosts, origins, invalid payloads and unsupported methods', async t => {
  mkdirSync('tmp', {recursive:true});
  const root = mkdtempSync('tmp/http-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  cpSync('examples/starter', root, {recursive:true});
  const {server,url} = await serveHttp({ root, port: 0, prefix:'fa' });
  t.after(() => server.close());
  const send = (body, headers={}) => fetch(url, { method:'POST',
    headers:{'content-type':'application/json', ...headers}, body:JSON.stringify(body) });
  assert.equal((await fetch(url)).status, 405);
  const status = await new Promise((resolve, reject) => {
    request(url, {headers:{Host:'untrusted.invalid'}}, res => {
      res.resume();
      resolve(res.statusCode);
    }).on('error',reject).end();
  });
  assert.equal(status,403);
  assert.equal((await send({}, {origin:'https://example.org'})).status,403);
  assert.equal((await send({}, {'content-type':'text/plain'})).status,415);
  assert.equal((await send({})).status,400);
  const hello = await send({jsonrpc:'2.0',id:0,method:'initialize',params:{
    protocolVersion:'2025-06-18',clientInfo:{name:'local-test',version:'1'},capabilities:{}
  }});
  const {result} = await hello.json();
  assert.ok(result.capabilities.tools && result.capabilities.prompts);
  assert.equal((await send({jsonrpc:'2.0',method:'notifications/initialized'})).status,202);
  const reply = await send({jsonrpc:'2.0',id:1,method:'prompts/list'});
  assert.equal((await reply.json()).result.prompts.length,7);
  const inventory = await send({jsonrpc:'2.0',id:2,method:'tools/list'});
  assert.deepEqual((await inventory.json()).result.tools.map(t=>t.name).sort(),
    ['fa_get','fa_render','fa_search']);
  const rejected = await send({jsonrpc:'2.0',id:3,method:'tools/call',
    params:{name:'fa_create',arguments:{category:'demo',slug:'blocked',title:'blocked',body:'blocked'}}});
  const denied = await rejected.json();
  assert.ok(denied.error || denied.result?.isError);
  assert.equal((await openRepo(root).validate()).promptCount,7);
});
