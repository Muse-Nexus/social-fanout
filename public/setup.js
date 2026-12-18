// Guest setup has no account inventory, API keys, provider grants, or publish calls.
export const SETUP_PROVIDER_IDS = ['meta','instagram','twitter','threads','linkedin','linkedin-pages','youtube','tiktok','bluesky','discord','reddit','pinterest'];
export function setupReturnPath(provider) {
  return '/dashboard/setup' + (SETUP_PROVIDER_IDS.includes(provider) ? '?provider=' + encodeURIComponent(provider) : '');
}
export function trustedOAuthRedirect(value, configuredUrl) {
  try {
    const target=new URL(value), configured=new URL(configuredUrl);
    return target.protocol==='https:' && configured.protocol==='https:' && target.origin===configured.origin && target.pathname==='/auth/v1/authorize' && target.searchParams.get('provider')==='google' ? target.href : null;
  } catch { return null; }
}
export function readSetupAvailability(text) {
  try {
    const rows=JSON.parse(text);
    if (!Array.isArray(rows)) return [];
    return SETUP_PROVIDER_IDS.map(id=>{
      const row=rows.find(value=>value && value.id===id);
      const status=['production','limited','sandbox','unconfigured'].includes(row?.status) ? row.status : 'unconfigured';
      return {id,status,available:status==='production' && row?.available===true};
    });
  } catch { return []; }
}
export function initializeGuestSetup(document, environment=window) {
  const availability=readSetupAvailability(document.getElementById('setup-availability')?.textContent || '[]');
  const allowed=new Set(availability.filter(row=>row.available).map(row=>row.id));
  const dialog=document.getElementById('setup-auth');
  const message=document.getElementById('setup-auth-message');
  const google=document.getElementById('setup-google');
  const emailButton=document.getElementById('setup-email-submit');
  const email=document.getElementById('setup-email');
  const passwordLink=document.getElementById('setup-password-link');
  const signInLink=document.getElementById('setup-signin-link');
  let selectedProvider=new URLSearchParams(environment.location.search).get('provider');
  if (!SETUP_PROVIDER_IDS.includes(selectedProvider)) selectedProvider=null;
  // Keep campaign context on first-party pages only. Never nest it in auth callbacks.
  const query = new URLSearchParams(environment.location.search);
  const campaign = new URLSearchParams();
  for (const field of ['utm_source','utm_medium','utm_campaign','utm_content','utm_term','ref']) {
    const values = query.getAll(field);
    if (values.length === 1 && values[0].trim() && values[0].length <= 500) {
      campaign.set(field, values[0].trim());
    }
  }
  function updateAccountLinks() {
    const next = encodeURIComponent(setupReturnPath(selectedProvider));
    const suffix = campaign.size ? '&' + campaign : '';
    passwordLink.href = '/login.html?mode=signup&next=' + next + suffix;
    signInLink.href = '/login.html?next=' + next + suffix;
    document.getElementById('setup-create').href = passwordLink.href;
    document.getElementById('setup-signin').href = signInLink.href;
  }
  updateAccountLinks();
  let lastTrigger=null, generation=0, busy=false, clientPromise;
  function showMessage(text) { message.textContent=text; message.hidden=false; }
  function setBusy(value) { busy=value;google.disabled=value;emailButton.disabled=value;email.disabled=value;dialog.setAttribute('aria-busy',String(value)); }
  function highlight() {
    document.querySelectorAll('[data-provider]').forEach(card=>card.classList.toggle('selected',card.dataset.provider===selectedProvider));
  }
  function closeAttempt() { generation++;setBusy(false);message.hidden=true; }
  function open(provider, trigger) {
    if (!allowed.has(provider)) return;
    generation++;setBusy(false);selectedProvider=provider;lastTrigger=trigger;highlight();message.hidden=true;
    const name = trigger.closest('[data-provider]').querySelector('h2').textContent;
    document.getElementById('setup-auth-detail').textContent =
      'No card required. After signing in, you can connect ' + name + '.';
    updateAccountLinks();
    const path = setupReturnPath(selectedProvider) + (campaign.size ? '&' + campaign : '');
    environment.history.replaceState(null,'',path);
    if(typeof dialog.showModal==='function') dialog.showModal();
    else environment.location.assign(passwordLink.href);
  }
  document.querySelectorAll('[data-connect-provider]').forEach(button=>{
    const row=availability.find(value=>value.id===button.dataset.connectProvider);
    const label=document.querySelector('[data-status-for="'+button.dataset.connectProvider+'"]');
    const available=allowed.has(button.dataset.connectProvider);
    button.disabled=!available;
    button.textContent=available ? 'Connect' : 'Unavailable';
    if(label) label.textContent=available ? 'Ready to connect' : row?.status==='limited' ? 'Limited access' : row?.status==='sandbox' ? 'Test accounts only' : 'Not available';
    button.addEventListener('click',()=>open(button.dataset.connectProvider,button));
  });
  highlight();
  document.getElementById('setup-auth-close').addEventListener('click',()=>{closeAttempt();dialog.close();});
  dialog.addEventListener('cancel',closeAttempt);
  dialog.addEventListener('close',()=>{closeAttempt();lastTrigger?.focus();});
  async function authClient() {
    const url=environment.__ENV__?.SUPABASE_URL, anon=environment.__ENV__?.SUPABASE_ANON_KEY;
    if(!url || !anon) throw new Error('Sign-in is unavailable right now. Please try again later.');
    clientPromise ||= import('https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm').then(({createClient})=>createClient(url,anon)).catch(error=>{clientPromise=undefined;throw error;});
    return clientPromise;
  }
  async function authenticate(method) {
    if(busy || !dialog.open || !allowed.has(selectedProvider)) return;
    const address=email.value.trim();
    if(method==='email' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address)) {showMessage('Enter your email address.');email.focus();return;}
    const attempt=++generation, provider=selectedProvider;
    setBusy(true);message.hidden=true;
    try {
      const client=await authClient();
      if(attempt!==generation || !dialog.open || provider!==selectedProvider) return;
      const redirect=environment.location.origin+'/login.html?next='+encodeURIComponent(setupReturnPath(provider));
      const result=method==='google'
        ? await client.auth.signInWithOAuth({provider:'google',options:{redirectTo:redirect,skipBrowserRedirect:true,queryParams:{prompt:'select_account'}}})
        : await client.auth.signInWithOtp({email:address,options:{emailRedirectTo:redirect}});
      if(attempt!==generation || !dialog.open || provider!==selectedProvider) return;
      if(result.error) showMessage(result.error.message || 'Sign-in could not be completed. Please try again.');
      else if(method==='email') showMessage('Check your inbox. Your sign-in link returns to this destination in Publishing setup.');
      else {
        const target=trustedOAuthRedirect(result.data?.url,environment.__ENV__?.SUPABASE_URL);
        if(!target) throw new Error('The sign-in destination could not be verified. Please try again.');
        environment.location.assign(target);
      }
    } catch(error) {
      if(attempt===generation && dialog.open) showMessage(error.message || 'Sign-in could not be completed. Please try again.');
    } finally { if(attempt===generation) setBusy(false); }
  }
  google.addEventListener('click',()=>authenticate('google'));
  document.getElementById('setup-email-form').addEventListener('submit',event=>{event.preventDefault();authenticate('email');});
}
if(typeof document!=='undefined' && document.getElementById('setup-availability')) initializeGuestSetup(document);
