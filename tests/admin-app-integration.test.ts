import request from "supertest";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { createTestAdapter } from "./helpers.js";

const secret = "owner-only-synthetic-secret-".repeat(3);
function app() {
  return createApp({ apiKeys: ["bootstrap-fixture"], adapter: createTestAdapter(), adminToken: secret, dashboardUrl: "https://socialfanout.test/dashboard" });
}

describe("owner boundary in the complete application", () => {
  it.each(["/admin/login", "/AdMiN/login"])("sanitizes malformed JSON before the shared parser at %s", async path => {
    const response = await request(app()).post(path).set("Origin", "https://socialfanout.test").set("Content-Type", "application/json").send('{"token":"PRIVATE_SUBMITTED_SECRET');
    expect(response.status).toBe(400);
    expect(response.headers["cache-control"]).toContain("no-store");
    expect(response.headers["content-security-policy"]).toContain("frame-ancestors 'none'");
    expect(response.text).not.toContain("PRIVATE_SUBMITTED_SECRET");
    expect(response.text).not.toContain("SyntaxError");
  });
  it("preserves owner session routing without a customer API-key grant", async () => {
    const instance = app();
    const blocked = await request(instance).get("/admin/health").set("x-api-key", "bootstrap-fixture");
    expect(blocked.status).toBe(401);
    expect(blocked.headers["cache-control"]).toContain("no-store");
    const login = await request(instance).post("/admin/login").set("Origin", "https://socialfanout.test").type("form").send({ token: secret });
    expect(login.status).toBe(303);
    const cookies = login.headers["set-cookie"] as unknown as string[];
    const cookie = cookies.find((value) => value.startsWith("__Host-socialfanout_owner="))!;
    expect(cookie).not.toContain(secret);
    expect((await request(instance).get("/ADMIN/health").set("Cookie", cookie.split(";")[0])).status).toBe(200);
    expect((await request(instance).post("/admin/login/session").set("Origin", "https://socialfanout.test")).status).toBe(404);
  });
});
