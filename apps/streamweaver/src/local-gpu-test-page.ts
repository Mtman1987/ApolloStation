// Diffusers.js browser test page: generation runs on the visitor GPU (WebGPU),
// Node 2 only serves this static HTML. Model weights download from HF Hub to the browser cache.
export const LOCAL_GPU_TEST_HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>SpaceMountain Local GPU Test — Diffusers.js Wan 2.1</title>
<style>
:root{color-scheme:dark}body{margin:0;font-family:system-ui,sans-serif;background:#0b1020;color:#eef2ff}
main{max-width:880px;margin:auto;padding:24px}section{background:#151c33;border:1px solid #2b3763;border-radius:18px;padding:20px;margin:16px 0}
label{display:grid;gap:6px;margin:12px 0;color:#b9c4e8}textarea,input,select{padding:11px;border-radius:10px;border:1px solid #3a4780;background:#0d1430;color:#fff}
.row{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:12px}button{padding:13px 18px;border:0;border-radius:12px;background:#7c5cff;color:white;font-weight:800;cursor:pointer}
button:disabled{opacity:.45;cursor:wait}video{width:100%;border-radius:14px;background:#000}pre{white-space:pre-wrap;overflow-wrap:anywhere;background:#080d1d;padding:14px;border-radius:12px;min-height:90px}
.warn{color:#ffd479}.ok{color:#8df0b3}a{color:#aebfff}
</style></head><body><main>
<h1>🚀 Local GPU Test</h1>
<p>Wan 2.1 1.3B runs <strong>in this browser, on your GPU</strong> via Diffusers.js/WebGPU. No SpaceMountain server generation, no ZeroGPU quota. First run downloads about <strong>6.7 GB</strong> and caches it in the browser.</p>
<section>
<div class="row">
<label>Prompt<textarea id="prompt" rows="4">A red heeler dog chases a frisbee across a sunny field, smooth tracking shot, natural motion</textarea></label>
</div>
<div class="row">
<label>Frames<select id="frames"><option>17</option><option selected>33</option><option>49</option><option>81</option></select></label>
<label>Size<select id="size"><option value="832x480" selected>832×480 landscape</option><option value="480x832">480×832 portrait</option><option value="640x384">640×384 faster</option></select></label>
<label>Seed<input id="seed" type="number" value="0"></label>
<label>Steps<input id="steps" type="number" value="30" min="1" max="50"></label>
</div>
<label><span><input id="causvid" type="checkbox"> CausVid 4-step LoRA — faster test, <span class="warn">non-commercial license</span></span></label>
<label><span><input id="offload" type="checkbox" checked> CPU offload (recommended for 8 GB VRAM)</span></label>
<p><button id="check">1. Check GPU</button> <button id="run">2. Generate locally</button> <button id="cancel" disabled>Cancel</button></p>
<p id="status">Use Chrome/Edge on the PC. Optional speed flag: <code>chrome://flags/#enable-unsafe-webgpu</code></p>
<video id="video" controls playsinline></video>
<p><a id="download" hidden download="spacemountain-local-wan.mp4">Download MP4</a></p>
<pre id="log"></pre>
</section>
<section><h2>📩 DM worker</h2>
<p>Opened from a signed <code>!local</code> DM link, this tab becomes the worker: it polls your DM queue, renders each prompt on this GPU, and posts the clip back to your DM + gallery. No token to paste — the link itself is the capability, so keep it private. Manual Generate above never uploads; worker mode uploads only finished DM jobs.</p>
<p><button id="worker">▶ Start DM worker</button> <span id="worker-status">Worker off.</span></p>
</section>
<section><h2>What this proves</h2><p>Browser lane is text-to-video only. Image-to-video and motion-mimic belong to the local ComfyUI worker package.</p></section>
</main>
<script type="module">
const $=id=>document.getElementById(id), logEl=$('log'), statusEl=$('status');
const MODEL='Wan-AI/Wan2.1-T2V-1.3B-Diffusers';
let pipe=null, controller=null;
function log(...a){const s=a.map(x=>typeof x==='string'?x:JSON.stringify(x)).join(' ');logEl.textContent+=s+'\n';logEl.scrollTop=logEl.scrollHeight;console.log(...a)}
function setStatus(s,cls=''){statusEl.textContent=s;statusEl.className=cls}
async function loadLib(){return import('https://cdn.jsdelivr.net/npm/@huggingface/diffusers@0.0.1-preview.1')}
$('check').onclick=async()=>{try{
  setStatus('Checking WebGPU…');log('secureContext',window.isSecureContext,'navigator.gpu',!!navigator.gpu);
  if(!navigator.gpu)throw new Error('WebGPU unavailable — use current Chrome/Edge on the PC.');
  const adapter=await navigator.gpu.requestAdapter();log('adapter',adapter?adapter.info||'present':'none');
  if(!adapter)throw new Error('No WebGPU adapter returned.');
  const {DiffusionPipeline}=await loadLib();
  const result=await DiffusionPipeline.checkAvailability(MODEL);log('checkAvailability',result);
  setStatus(result.ok?'GPU check passed. Generate when ready — first run downloads ~6.7 GB.':'GPU check failed: '+(result.reason||'unknown'),result.ok?'ok':'warn');
}catch(e){log('ERROR',e.stack||e.message);setStatus(e.message,'warn')}};
$('cancel').onclick=()=>controller?.abort();
async function generateBlob(promptText){
  controller=new AbortController();
  const {Generator,WanPipeline,export_to_video}=await loadLib();
  if(!pipe){
    setStatus('Loading Wan 2.1 — first run downloads ~6.7 GB…');
    pipe=await WanPipeline.from_pretrained(MODEL,{progress_callback:p=>log('load',p)});
    if($('offload').checked&&pipe.enable_model_cpu_offload){pipe.enable_model_cpu_offload();log('CPU offload enabled')}
  }
  const causvid=$('causvid').checked;
  if(causvid&&!pipe.__causvid){await pipe.load_lora_weights('Kijai/WanVideo_comfy');pipe.__causvid=true;log('CausVid loaded (non-commercial)')}
  const [width,height]=$('size').value.split('x').map(Number);
  const steps=causvid?4:Number($('steps').value);
  setStatus('Generating on your GPU… keep this tab open.');
  const {frames}=await pipe({prompt:promptText,height,width,num_frames:Number($('frames').value),num_inference_steps:steps,guidance_scale:causvid?1:5,generator:new Generator().manual_seed(Number($('seed').value)||0),signal:controller.signal,progress_callback:p=>log('generate',p)});
  return export_to_video(frames[0],undefined,16);
}
$('run').onclick=async()=>{
  $('run').disabled=true;$('cancel').disabled=false;
  const started=performance.now();
  try{
    const blob=await generateBlob($('prompt').value);
    const url=URL.createObjectURL(blob);$('video').src=url;const d=$('download');d.href=url;d.hidden=false;
    const secs=((performance.now()-started)/1000).toFixed(1);log('done seconds',secs,'bytes',blob.size);
    setStatus('Done in '+secs+'s — generated locally.','ok');
  }catch(e){log('ERROR',e.stack||e.message);setStatus(e.name==='AbortError'?'Cancelled.':e.message,'warn')}
  finally{$('run').disabled=false;$('cancel').disabled=true}
};
// DM worker: poll the signed queue, render, upload, repeat. The ?k=
// capability comes from the !local DM link — nothing to paste.
const workerKey=new URLSearchParams(location.search).get('k')||'';
let workerOn=false;
function setWorker(s){$('worker-status').textContent=s}
async function workerLoop(){
  while(workerOn){
    try{
      const claim=await fetch('/api/local-gpu/claim?k='+encodeURIComponent(workerKey),{method:'POST'});
      const data=await claim.json().catch(()=>({}));
      if(!claim.ok)throw new Error(data.error||('claim HTTP '+claim.status));
      if(!data.job){setWorker('Worker on — waiting for !local jobs from your DM…');await new Promise(r=>setTimeout(r,5000));continue}
      const job=data.job;
      setWorker('Rendering DM job: '+job.prompt.slice(0,120));
      log('worker job',job.id,job.prompt);
      $('prompt').value=job.prompt;
      try{
        const blob=await generateBlob(job.prompt);
        const url=URL.createObjectURL(blob);$('video').src=url;
        setWorker('Uploading clip to your DM…');
        const done=await fetch('/api/local-gpu/complete?k='+encodeURIComponent(workerKey)+'&job='+encodeURIComponent(job.id),{method:'POST',headers:{'content-type':blob.type||'video/mp4'},body:blob});
        const doneData=await done.json().catch(()=>({}));
        if(!done.ok)throw new Error(doneData.error||('complete HTTP '+done.status));
        setWorker('Posted to DM + gallery. Waiting for next job…');
        log('worker done',job.id,'bytes',blob.size);
      }catch(e){
        log('worker ERROR',e.stack||e.message);
        await fetch('/api/local-gpu/fail?k='+encodeURIComponent(workerKey)+'&job='+encodeURIComponent(job.id),{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({reason:String(e.message||e).slice(0,200)})}).catch(()=>{});
        setWorker('Job failed (DM notified): '+e.message);
        await new Promise(r=>setTimeout(r,5000));
      }
    }catch(e){
      log('worker poll ERROR',e.message);setWorker('Worker poll error: '+e.message+' — retrying…');
      await new Promise(r=>setTimeout(r,10000));
    }
  }
  setWorker('Worker off.');
}
$('worker').onclick=()=>{
  if(!workerKey){setWorker('No signed link — send !local <prompt> in your DM and open the link Athena replies with.');return}
  workerOn=!workerOn;
  $('worker').textContent=workerOn?'⏸ Stop DM worker':'▶ Start DM worker';
  if(workerOn)workerLoop();
};
if(workerKey)setWorker('Signed DM link detected — press Start DM worker.');
log('Ready. Check GPU first; no model downloads until Generate.');
</script></body></html>
`;
