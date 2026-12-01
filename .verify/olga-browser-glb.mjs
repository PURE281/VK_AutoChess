import puppeteer from 'puppeteer-core';
const browser = await puppeteer.launch({executablePath:'C:/Program Files/Google/Chrome/Application/chrome.exe',headless:true,args:['--disable-gpu','--no-sandbox','--use-angle=swiftshader'],defaultViewport:{width:900,height:700}});
const page = await browser.newPage();
const errors=[];
page.on('pageerror',e=>errors.push(e.message));
page.on('console',m=>{if(m.type()==='error')errors.push(m.text())});
await page.goto('http://127.0.0.1:5173/',{waitUntil:'domcontentloaded'});
const result = await page.evaluate(async () => {
  const mod = await import('/@fs/C:/work/offline_game/autochess_web/node_modules/three/examples/jsm/loaders/GLTFLoader.js');
  const response = await fetch('/assets/models/309001.glb');
  if (!response.ok) throw new Error(`glb fetch ${response.status}`);
  const buffer = await response.arrayBuffer();
  const gltf = await new Promise((resolve,reject)=>new mod.GLTFLoader().parse(buffer,'',resolve,reject));
  let skinnedMeshes=0, texturedMaterials=0;
  gltf.scene.traverse(node=>{
    if (node.isSkinnedMesh) skinnedMeshes+=1;
    if (node.material?.map) texturedMaterials+=1;
  });
  return {bytes:buffer.byteLength,clips:gltf.animations.map(c=>c.name),skinnedMeshes,texturedMaterials};
});
const required=['wait','run','attack','skill','damage','down','win'];
const missing=required.filter(key=>!result.clips.some(name=>name.toLowerCase().includes(`@${key}`)));
if (missing.length || !result.skinnedMeshes || errors.length) throw new Error(JSON.stringify({missing,errors,result}));
console.log(JSON.stringify({ok:true,...result,clips:result.clips.length,sampleClips:result.clips.slice(0,8)}));
await browser.close();
