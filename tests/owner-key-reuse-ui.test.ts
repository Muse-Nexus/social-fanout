import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
const html = readFileSync(new URL("../src/dashboard/ui.html", import.meta.url), "utf8");
const start = html.indexOf("      async function moveOwnedConnection(");
const end = html.indexOf("      async function loadAccounts()", start);
const moveSource = html.slice(start, end);
function harness(approve = true) {
  return new Function("approve", `
    let availableOwnedConnections = [{id:"facebook",platform:"meta",handle:"Muse Nexus",sourceKeyName:"Original",moveAllowed:true}];
    let publishingConnectionMovePending = false;
    let pendingOAuthKey = "";
    let publishingKeySwitchPending = null;
    let publishingKeyCreationPending = null;
    let accountInventoryLoading = false;
    let activeKey = "id:musa";
    let selectedKeyRevision = 1;
    let dashboardConnections = [];
    const dashboardKeys = [{id:"musa",name:"MUSA"}];
    const API = "";
    const calls = [];
    const refresh = [];
    const confirmations = [];
    let finish;
    function activeOwnedKeyId() { return activeKey.slice(3); }
    function confirm(message) { confirmations.push(message); return approve; }
    function providerLabel() { return "Facebook Pages"; }
    function keyAuthHeaders() { return {"x-api-key":activeKey}; }
    function dashboardFetch(url,init) { calls.push({url,init}); return new Promise(resolve=>finish=resolve); }
    function resetSelectedKeyUiState() { selectedKeyRevision++; refresh.push("reset"); }
    async function loadKeys() { refresh.push("keys"); }
    async function loadAccounts() { refresh.push("accounts"); }
    async function loadStats() { refresh.push("stats"); }
    function renderPublishingKeyControl() {}
    function renderPlatformGrid() {}
    function toast() {}
    function messageFrom(_value,fallback) { return fallback; }
    ${moveSource}
    return { moveOwnedConnection,calls,refresh,confirmations,finish:()=>finish({ok:true,json:async()=>({ok:true})}),switchKey:()=>{activeKey="id:other";selectedKeyRevision++;} };
  `)(approve) as { moveOwnedConnection: (id: string)=>Promise<void>; calls: Array<{url:string;init:{headers:Record<string,string>}}>;
    refresh:string[];confirmations:string[];finish:()=>void;switchKey:()=>void };
}
describe("owned connection move interaction", () => {
  it("cancels without a request and names both workspaces", async () => {
    const h = harness(false);
    await h.moveOwnedConnection("facebook");
    expect(h.calls).toHaveLength(0);
    expect(h.confirmations[0]).toContain("from Original to MUSA");
  });
  it("permits only one move while in flight, captures the target key and reloads fresh state", async () => {
    const h = harness();
    const first = h.moveOwnedConnection("facebook");
    await h.moveOwnedConnection("facebook");
    expect(h.calls).toHaveLength(1);
    expect(h.calls[0]!.init.headers["x-api-key"]).toBe("id:musa");
    h.finish(); await first;
    expect(h.refresh).toEqual(["reset","keys","accounts","stats"]);
  });
  it("does not apply an old-key completion to a different selection", async () => {
    const h = harness();
    const pending = h.moveOwnedConnection("facebook");
    h.switchKey(); h.finish(); await pending;
    expect(h.refresh).toEqual([]);
  });
});

describe("one Instagram connection journey", () => {
  const source = html.slice(html.indexOf("      function instagramConnectionSteps("), html.indexOf("      function connectInstagramAccount("));
  const steps = new Function(`${source}; return instagramConnectionSteps;`)() as (connections: unknown[]) => { publishing: boolean; comments: boolean; messages: boolean; next: null | {id:string;useCase:string} };
  const publishing = { platform:"instagram",handle:"@muse",capabilities:{publish:true} };
  const comments = { platform:"instagram_comments",handle:"@muse · Comments",capabilities:{comments:true} };
  const messages = { platform:"instagram_messages",handle:"@muse · Messages",capabilities:{messages:true} };
  it("continues from publishing through missing comments and messages on the same card", () => {
    expect(steps([]).next?.id).toBe("instagram");
    expect(steps([publishing]).next?.id).toBe("instagram_comments");
    expect(steps([publishing,comments]).next?.id).toBe("instagram_messages");
    expect(steps([publishing,comments,messages]).next).toBeNull();
  });
  it("does not treat another handle's inbox or pending grants as connected", () => {
    expect(steps([publishing,{...comments,handle:"@other · Comments"},messages]).comments).toBe(false);
    expect(steps([publishing,{...comments,capabilities:{comments:false,pendingComments:true}},messages]).next?.id).toBe("instagram_comments");
  });
});

describe("owner grant billing action", () => {
  it.each([undefined, "cus_synthetic"])("shows the portal only when an actual customer binding exists (%s)", customer => {
    const billingSource = html.slice(html.indexOf("function renderBillingSummary("), html.indexOf("function renderDestinationHealth("));
    const statusSource = html.slice(html.indexOf("function billingStatusLabel("), html.indexOf("function openSignupPlan("));
    const nodes = Object.fromEntries(["billing-summary","x-usage-summary","x-link-pack-btn","billing-portal-btn","billing-grace-banner"].map(id=>[id,{style:{display:""},textContent:""}]));
    const render = new Function("document","activeKey",billingSource+statusSource+"; return renderBillingSummary;")({getElementById:(id:string)=>nodes[id]},"id:owner");
    render({billing:{plan:"builder",source:"internal",status:"active",...(customer ? {stripeCustomerId:customer}:{})}},[]);
    expect(nodes["billing-portal-btn"]!.style.display).toBe(customer ? "inline-flex":"none");
  });
});
