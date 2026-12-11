import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";

const migrationPath =
  "supabase/migrations/20260926020000_commercial_money_events.sql";
const rollbackPath =
  "supabase/rollback/20260926020000_commercial_money_events.sql";

describe("commercial money database contract", () => {
  it("keeps raw Stripe ids service-only and exposes a pseudonymous collector", async () => {
    const sql = await readFile(migrationPath, "utf8");
    expect(sql).toMatch(/create table public\.commercial_money_event_snapshots/);
    expect(sql).toMatch(
      /revoke all on public\.commercial_money_event_snapshots[\s\S]*from public, anon, authenticated, service_role/,
    );
    expect(sql).toMatch(
      /grant execute on function public\.record_commercial_money_event_snapshot[\s\S]*to service_role/,
    );
    expect(sql).toMatch(
      /grant execute on function public\.get_connector_money_receipts\(\)[\s\S]*to service_role/,
    );

    const collector = sql.slice(
      sql.indexOf("create function public.get_connector_money_receipts"),
    );
    expect(collector).toContain("'sfm_' || encode");
    expect(collector).toContain("'sfk_' || encode");
    expect(collector).not.toMatch(/returns table\([\s\S]*stripe_event_id text/);
    expect(collector).not.toMatch(/returns table\([\s\S]*api_key_id text/);
  });

  it("deduplicates invoice aliases and refund updates by economic object", async () => {
    const sql = await readFile(migrationPath, "utf8");
    expect(sql).toMatch(
      /distinct on \([\s\S]*snapshots\.kind[\s\S]*snapshots\.economic_object_type[\s\S]*snapshots\.economic_object_id/,
    );
    expect(sql).toContain("snapshots.occurred_at desc");
    expect(sql).toContain("snapshots.recorded_at desc");
    expect(sql).toContain("acquisition_source in ('claude','openai','unknown','multiple')");
    expect(sql).toContain("connector_source in ('claude','openai','unknown','multiple')");
  });

  it("has a bounded rollback", async () => {
    const sql = await readFile(rollbackPath, "utf8");
    expect(sql).toContain("drop function if exists public.get_connector_money_receipts");
    expect(sql).toContain("drop table if exists public.commercial_money_event_snapshots");
  });
});
