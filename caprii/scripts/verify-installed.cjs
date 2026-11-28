'use strict';
// Run on a fresh Windows CI machine after a silent install of the just-built binary.
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict'),{execFileSync}=require('node:child_process');
(async()=>{
 assert.equal(process.platform,'win32','Installed Windows verification requires Windows');
 const root=process.env.CAPRII_INSTALLED_DIR;assert.ok(root,'CAPRII_INSTALLED_DIR is required');
 const asar=await import('@electron/asar'),archive=path.join(root,'resources/app.asar');let checked=0;
 const files=execFileSync('git',['ls-files','-z','src','assets','scripts','LICENSE','test-lab/dist','browser-extension'],{encoding:'utf8'}).split('\0').filter(Boolean);
 for(const file of files){
  if(!fs.statSync(file).isFile())continue;
  const unpacked=path.join(root,'resources/app.asar.unpacked',file);
  const installed=file.startsWith('browser-extension/')?fs.readFileSync(path.join(root,'resources',file)):fs.existsSync(unpacked)?fs.readFileSync(unpacked):asar.extractFile(archive,path.normalize(file));
  assert.ok(installed.equals(fs.readFileSync(file)),file+' differs from the source used to build this installer');checked++;
 }
 const pkg=JSON.parse(asar.extractFile(archive,'package.json')),source=require('../package.json');
 for(const key of ['version','main','license'])assert.equal(pkg[key],source[key],key+' mismatch');
 console.log('PASS actual installed '+pkg.version+': '+checked+' source/resource files, extension, scripts and Windows helpers match build source');
})().catch(error=>{console.error(error.message);process.exitCode=1;});
