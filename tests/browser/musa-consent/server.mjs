// Actual consent markup/script with a synthetic local session and blocked decisions.
// No real credentials, provider requests, auth writes or storage access.
import {createServer} from 'node:http';
import {readFile} from 'node:fs/promises';
const token='synthetic.'+Buffer.from(JSON.stringify({exp:4102444800})).toString('base64url')+'.synthetic';
const html=(await readFile(new URL('../../../public/oauth/consent.html',import.meta.url),'utf8'))
 .replace('accessToken = localStorage.getItem("spa_sb_token") || "";',`accessToken = ${JSON.stringify(token)};`)
 .replace('<main>','<main><p style="color:#ffb6ae">ISOLATED LOCAL QA · Synthetic consent · Provider actions blocked</p>');
const inventoryHtml=(await readFile(new URL('../../../public/integrations/musa/accounts.html',import.meta.url),'utf8'))
 .replace("token=localStorage.getItem('spa_sb_token')||'';",`token=${JSON.stringify(token)};`)
 .replace('<body><main>','<body><main><p>ISOLATED LOCAL QA · Fictional accounts · Approvals blocked</p>');
createServer((req,res)=>{
 res.setHeader('Cache-Control','no-store');
 if(req.url.startsWith('/integrations/musa/accounts/details')){
  res.setHeader('content-type','application/json');res.end(JSON.stringify({ok:true,grantId:'synthetic-grant',attemptId:'synthetic-attempt',selectedWorkspace:'Fictional Harbor',connections:[{handle:'Fictional Harbor',provider:'linkedin',status:'active',workspaceName:'Harbor'},{handle:'fictional.harbor.clips',provider:'tiktok',status:'active',workspaceName:'Studio'}]}));return;
 }
 if(req.method==='GET' && req.url.startsWith('/integrations/musa/accounts.html')){res.setHeader('content-type','text/html');res.end(inventoryHtml);return;}
 if(req.url.startsWith('/oauth/consent/details')){
  res.setHeader('content-type','application/json');res.end(JSON.stringify({ok:true,mode:'musa',client:{name:'Musa · Fictional operator'},redirectUri:'https://connect.bookmusa.com/social/return',scopes:['openid'],capabilities:['Read connected accounts and publishing support for the selected workspace. Other workspaces require separate account-sync approval.','Start connections to supported social networks through SocialFanout. You approve access on each network before an account is added.','Publish posts you explicitly review in Musa to supported accounts in the selected workspace, including saved images where supported, and read their receipts. Platform permissions and format limits apply. Nothing publishes during connection.'],keys:[{id:'synthetic-workspace',name:'Fictional operator',plan:'pro',billingStatus:'active'}]}));return;
 }
 if(req.method!=='GET'){res.writeHead(409,{'content-type':'application/json'});res.end(JSON.stringify({ok:false,error:{message:'Isolated QA: authorization decisions are blocked.'}}));return;}
 res.setHeader('content-type','text/html');res.end(html);
}).listen(4272,'127.0.0.1',()=>process.stdout.write('Isolated actual consent UI: http://127.0.0.1:4272/oauth/consent?authorization_id=synthetic\n'));
