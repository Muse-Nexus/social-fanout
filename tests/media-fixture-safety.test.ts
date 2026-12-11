import {describe,expect,it} from 'vitest';
import {assertDisposableMediaDatabase} from './helpers/media-fixture-safety.js';
const url='postgresql://postgres:synthetic@127.0.0.1:55439/media_assets_test';
const fresh={database:'media_assets_test',currentUser:'postgres',sessionUser:'postgres',serverVersion:170006,recovery:false,publicObjects:0,publicFunctions:0,publicTypes:0};
describe('non-destructive disposable media fixture admission',()=>{
 it('admits only expected empty PostgreSQL17 fixture',()=>expect(()=>assertDisposableMediaDatabase(url,fresh)).not.toThrow());
 it.each(['publicObjects','publicFunctions','publicTypes'])('refuses unrelated pre-existing %s before DDL',(field)=>expect(()=>assertDisposableMediaDatabase(url,{...fresh,[field]:1})).toThrow('No schema will be dropped'));
 it.each([{database:'customer_data'},{currentUser:'app'},{sessionUser:'app'},{serverVersion:160000},{recovery:true}])('refuses unexpected database identity %j',(change)=>expect(()=>assertDisposableMediaDatabase(url,{...fresh,...change})).toThrow());
 it('refuses remote targets even with a matching database name',()=>expect(()=>assertDisposableMediaDatabase('postgresql://postgres@production.example/media_assets_test',fresh)).toThrow());
});
