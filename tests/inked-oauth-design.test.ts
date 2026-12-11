import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe,expect,it } from "vitest";
import { renderOAuthPopupPage } from "../src/lib/oauth-popup.js";
const fingerprints = {"src/routes/oauth-handoff.ts": "ce47a980620275faa4e9696d2e0e0ff17f574c508128af7fc97c17a03d8a072c", "src/lib/oauth-popup.ts": "6921ad0704c8ccf26bb6f677df79806709134d7137b6d24193fe176d8c21a76e"} as const;
describe("Inked OAuth presentation",()=>{
 it.each(Object.keys(fingerprints) as Array<keyof typeof fingerprints>)("changes only CSS and decorative wordmark in %s",path=>{
   const source=readFileSync(path,"utf8");
   const logic=source.replace(/<div class="inked-handoff-wordmark"[\s\S]*?<\/div>\n?/g,"").replace(/<style>[\s\S]*?<\/style>/g,"<style></style>");
   expect(createHash("sha256").update(logic).digest("hex")).toBe(fingerprints[path]);
   expect(source).toContain('background:#000000');
   expect(source).toContain('color:#DFDEDC');
   expect(source).toContain('background:#00ACAC');
   expect(source).toContain(':focus-visible');
   expect(source).toContain('aria-hidden="true" focusable="false"');
   expect(source).not.toContain('fonts.googleapis.com');
   expect(source).not.toContain('href="/inked');
 });
 it("renders success and failure with escaped messages and unchanged popup behaviors",()=>{
   const failure=renderOAuthPopupPage({ok:false,provider:"meta",message:'<script>alert("x")</script>'});
   const success=renderOAuthPopupPage({ok:true,provider:"instagram",standalone:true});
   expect(failure).toContain('Connection failed');
   expect(failure).toContain('&lt;script&gt;');
   expect(failure).not.toContain('<script>alert("x")</script>');
   expect(success).toContain('Instagram connected');
   expect(success).toContain('This account is connected. You can close this window.');
   for(const html of [failure,success]){
     expect(html).toContain('window.opener.postMessage(result, window.location.origin)');
     expect(html).toContain('window.close()');
     expect(html).toContain('class="inked-handoff-wordmark"');
   }
 });
});
