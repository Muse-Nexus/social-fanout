// Public composer: no account data, provider requests, or publishing before auth.
export const DRAFT_KEY = 'sf_public_publish_draft_v1';
export const RETURN_TO = '/dashboard/publishing?draft=public';
export const NETWORK_IDS = ['instagram','meta','twitter','linkedin','tiktok','threads','youtube','pinterest','bluesky','reddit','discord','linkedin-pages'];
export function normalizeDraft(value) {
  if (!value || typeof value !== 'object' || (value.version !== undefined && value.version !== 1)) return null;
  const timestamp=value.updatedAt ?? value.savedAt;
  const updatedAt=Number.isFinite(timestamp) && timestamp>=0 && timestamp<=Date.now() ? timestamp : 0;
  return { version:1, updatedAt,
    text:typeof value.text === 'string' ? value.text : '', mediaUrl:typeof value.mediaUrl === 'string' ? value.mediaUrl : '',
    timing:value.timing === 'schedule' ? 'schedule' : 'now', scheduledAt:typeof value.scheduledAt === 'string' ? value.scheduledAt : '',
    networks:Array.isArray(value.networks) ? [...new Set(value.networks.filter(id=>NETWORK_IDS.includes(id)))] : [] };
}
export function readDraft(storage) {
  try { return normalizeDraft(JSON.parse(storage.getItem(DRAFT_KEY) || 'null')); } catch { return null; }
}
export function initializePublishing(document, storage) {
  const fields = {text:document.getElementById('quick-publish-text'),mediaUrl:document.getElementById('quick-publish-media-url'),timing:document.getElementById('quick-publish-timing'),scheduledAt:document.getElementById('quick-publish-scheduled-at')};
  const dialog = document.getElementById('account');
  const message = document.getElementById('account-msg');
  let draft = readDraft(storage) || normalizeDraft({});
  const beacon = (name, extra={}) => window.SFTelemetry?.beacon(name,{variant:'publishing-v1',...extra});
  const updateTiming = () => { document.getElementById('quick-publish-scheduled-wrap').hidden = fields.timing.value !== 'schedule'; };
  function restore() { for (const [key,field] of Object.entries(fields)) field.value = draft[key]; updateTiming(); }
  function save() {
    draft = {...draft,updatedAt:Date.now()};
    for (const [key,field] of Object.entries(fields)) draft[key] = field.value;
    try { storage.setItem(DRAFT_KEY,JSON.stringify(draft)); return true; } catch { showMessage('Your browser could not save this draft. Copy your draft before signing in, or enable local storage and try again.'); return false; }
  }
  function showMessage(text) { message.hidden=false; message.textContent=text; }
  function requireAccount(network) {
    if (NETWORK_IDS.includes(network) && !draft.networks.includes(network)) draft.networks.push(network);
    const saved=save(); if(saved) message.hidden=true;
    beacon('start_connect_click',{count:draft.networks.length});
    if (typeof dialog.showModal === 'function') dialog.showModal();
    else if(saved) location.href='/login.html?mode=signup&next='+encodeURIComponent(RETURN_TO);
  }
  restore();
  let composeSent=false;
  for (const field of Object.values(fields)) { field.addEventListener('input',()=>{save();if(!composeSent && fields.text.value.trim().length>=10){composeSent=true;beacon('start_compose',{count:draft.networks.length});}}); field.addEventListener('change',()=>{updateTiming();save();}); }
  document.querySelectorAll('[data-connect-network]').forEach(button=>button.addEventListener('click',()=>requireAccount(button.dataset.connectNetwork)));
  document.getElementById('quick-publish-submit').addEventListener('click',()=>requireAccount());
  document.querySelectorAll('[data-connect-account]').forEach(button=>button.addEventListener('click',()=>requireAccount()));
  document.getElementById('account-close').addEventListener('click',()=>dialog.close());
  // A newer same-browser tab wins; never silently replace it with stale inputs.
  window.addEventListener('storage',event=>{if(event.key===DRAFT_KEY){const newer=readDraft(storage);if(newer && newer.updatedAt>draft.updatedAt){draft=newer;restore();}}});
  const authReturnUrl=location.origin+'/login.html?next='+encodeURIComponent(RETURN_TO);
  let clientPromise;
  async function authClient() {
    const url=window.__ENV__?.SUPABASE_URL, anon=window.__ENV__?.SUPABASE_ANON_KEY;
    if (!url || !anon) throw new Error('Sign-in is unavailable here. Please use the sign-in link.');
    clientPromise ||= import('https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm').then(({createClient})=>createClient(url,anon));
    return clientPromise;
  }
  document.getElementById('google').addEventListener('click',async()=>{
    if(!save())return;beacon('start_account_submit',{method:'google'});
    try {const client=await authClient();const {error}=await client.auth.signInWithOAuth({provider:'google',options:{redirectTo:authReturnUrl,queryParams:{prompt:'select_account'}}});if(error)showMessage(error.message);}catch(error){showMessage(error.message);}
  });
  document.getElementById('email-link').addEventListener('click',async()=>{
    const input=document.getElementById('email'),email=input.value.trim();
    if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)){showMessage('Enter your email address.');input.focus();return;}
    if(!save())return;beacon('start_account_submit',{method:'email'});
    try {const client=await authClient();const {error}=await client.auth.signInWithOtp({email,options:{emailRedirectTo:authReturnUrl}});showMessage(error ? error.message : 'Check your inbox. Open the link on this device to return to Publishing with your draft.');}catch(error){showMessage(error.message);}
  });
  beacon('start_view',{count:draft.networks.length});
}
if (typeof document !== 'undefined' && document.getElementById('quick-publish-text')) {
  let storage;try{storage=window.localStorage;}catch{storage={getItem:()=>null,setItem:()=>{throw new Error('unavailable');}};}
  initializePublishing(document,storage);
}
