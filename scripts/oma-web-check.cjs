'use strict';
const {chromium}=require('../work/ops-tools/node_modules/playwright-core');
const path=require('node:path');
const {pathToFileURL}=require('node:url');
const assert=require('node:assert/strict');
async function main(){
  const [bin,selector,target,expected]=process.argv.slice(2);
  const browser=await chromium.launch({executablePath:bin,headless:true,args:['--disable-background-networking','--disable-sync','--no-first-run'],chromiumSandbox:true});
  try{
    const session=await browser.newContext({offline:true,serviceWorkers:'block',acceptDownloads:false});
    const base=pathToFileURL(process.cwd()+path.sep).href;
    await session.route('**/*',r=>r.request().url().startsWith(base)?r.continue():r.abort());
    const page=await session.newPage(),errors=[];
    page.setDefaultTimeout(8000);
    page.on('pageerror',e=>errors.push(e.name));
    await page.goto(base+'index.html');
    if(selector)await page.locator(selector).click();
    await page.locator(target).waitFor({state:'visible'});
    assert.equal(await page.locator(target).innerText(),expected);
    assert.equal(errors.length,0);
    await page.screenshot({path:'result.png'});
  }finally{await browser.close();}
}
main().catch(e=>{console.error(e.message);process.exitCode=1;});
