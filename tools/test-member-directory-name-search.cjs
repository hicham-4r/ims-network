/* eslint-disable @typescript-eslint/no-require-imports -- Offline directory regression */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const root = path.resolve(__dirname, '..');
function load(file, imports) {
  const result = ts.transpileModule(fs.readFileSync(path.join(root, file), 'utf8'), {
    compilerOptions: {module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022},
    reportDiagnostics: true, fileName: file,
  });
  assert.equal(result.diagnostics.filter(d => d.category === ts.DiagnosticCategory.Error).length, 0);
  const exports = {};
  vm.runInNewContext(result.outputText, {exports, Buffer, require: name => {
    assert.ok(Object.hasOwn(imports, name), name); return imports[name];
  }}, {filename: file});
  return exports;
}
// Provider/validation mocks: assert the real directory module emits the intended
// query tree, preserving authorization, normalization, rate limiting and bounds.
const shape = {max: () => shape, min: () => shape, int: () => shape, nullable: () => shape,
  optional: () => shape, strict: () => shape, safeParse: data => ({success: true, data})};
const z = Object.fromEntries(['object','string','enum','literal','number'].map(k => [k, () => shape]));
const node = kind => (...args) => ({kind,args});
const columns = prefix => new Proxy({}, {get: (_, k) => `${prefix}.${String(k)}`});
const profiles = columns('profiles'), applicationUserState = columns('state');
let where, limit, calls, allowed = true, authorized = true;
const builder = {from: () => builder, innerJoin: () => builder,
  where: condition => {where = condition; return builder;}, orderBy: () => builder,
  limit: n => {limit = n; return Promise.resolve([]);}};
const directory = load('src/server/members/directory.ts', {
  'drizzle-orm': {...Object.fromEntries(['and','asc','eq','gt','like','or'].map(k => [k,node(k)])), sql: node('sql')},
  zod: {z}, '@/server/account-state/routing': {requireActiveMemberPage: async () => {
    calls.push('auth'); if (!authorized) throw Error('unauthorized'); return {session:{user:{id:'fixture'}}};}},
  '@/server/observability/page-timing': {measurePageStage: async (_, fn) => fn()},
  '@/server/db': {db:{select: () => {calls.push('query'); return builder;}}},
  '@/server/db/schema': {profiles, applicationUserState},
  '@/server/profile/normalize': load('src/server/profile/normalize.ts', {}),
  '@/server/redis/rate-limit': {checkRateLimit: async () => {calls.push('limit'); return {allowed};}},
  './search-rate-limit': {enforceMemberDirectoryRateLimit: d => {if (!d.allowed) throw Error('limited');}},
});
async function search(q) {
  calls = []; where = undefined; limit = undefined;
  await directory.listActiveMembers({q, year:'2024', mentorship:'open'});
  assert.deepEqual(calls, ['auth','limit','query']); assert.equal(limit, 13);
  assert.ok(where.args.some(n => n.kind === 'eq' && n.args[0] === 'state.status' && n.args[1] === 'ACTIVE'));
  assert.ok(where.args.some(n => n.kind === 'eq' && n.args[0] === 'profiles.graduationYear' && n.args[1] === 2024));
  assert.ok(where.args.some(n => n.kind === 'eq' && n.args[0] === 'profiles.mentorship' && n.args[1] === 'open'));
  const predicate = where.args.find(n => n.kind === 'or');
  if (!q.trim()) {assert.equal(predicate, undefined); return [];}
  assert.equal(predicate.args.length, 7); // six existing fields plus later-name words
  return predicate.args.filter(n => n.kind === 'like' && n.args[0] === 'profiles.displayNameSearch').map(n => n.args[1]);
}
async function main() {
  for (const [q, normalized] of [['  ALI  ','ali'],['Bennani','bennani'],['ben','ben'],['Ali   Bennani','ali bennani'],['Ben Ali','ben ali'],['a%_\\b','a\\%\\_\\\\b']]) {
    const patterns = await search(q);
    assert.deepEqual(Array.from(patterns), [`${normalized}%`, `% ${normalized}%`]);
  }
  await search('');
  calls = []; authorized = false;
  await assert.rejects(directory.listActiveMembers({q:'bennani'}), /unauthorized/); assert.deepEqual(calls,['auth']);
  calls = []; authorized = true; allowed = false;
  await assert.rejects(directory.listActiveMembers({q:'bennani'}), /limited/); assert.deepEqual(calls,['auth','limit']);
  console.log('DIRECTORY_NAME_SEARCH PASS (mocked query builder; no live database)');
}
main().catch(error => {console.error(error); process.exitCode = 1;});
