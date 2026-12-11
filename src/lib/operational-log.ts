/** Allowlisted stdout/stderr metadata. Never pass provider errors or payloads. */
const EVENTS = new Set([
  "operational_failure",
  "request_error",
  "oauth_callback_failed",
  "linkedin_token_refresh_failed_reconnect_required",
  "linkedin_organization_discovery_failed",
  "linkedin_organization_details_lookup_failed",
  "publish_retry_transient_publish_failure_attempt",
  "scheduled_publish_failed_to_claim_due_job_leaving_it_scheduled",
  "failed_to_mark_x_usage_storage_failure_for_scheduled_job",
  "failed_to_mark_x_allowance_failure_for_scheduled_job",
  "scheduled_publish_failed_to_release_x_usage_reservation",
  "failed_to_mark_scheduled_publish_job_as_failed",
  "scheduled_publish_failed_to_enqueue_failure_webhook",
  "scheduled_publish_failed_to_finalize_x_usage_reservation",
  "scheduled_publish_receipt_persistence_failed",
  "scheduled_publish_failed_to_record_usage_for_dispatched_job",
  "scheduled_publish_failed_to_enqueue_success_webhook",
  "scheduled_publish_tick_error",
  "publish_reconciliation_status_check_failed",
  "publish_reconciliation_tick_error",
  "error_log_write_failed",
  "error_log_network_error_while_recording_error",
  "analytics_write_failed",
  "analytics_network_error_while_recording_event",
  "failed_to_mark_publish_job_scheduled",
  "failed_to_persist_dry_run_publish_job",
  "failed_to_persist_successful_publish_job",
  "failed_to_persist_replayed_publish_job",
  "failed_to_persist_replay_failure",
  "failed_to_record_publish_success_for_usage",
  "failed_to_finalize_x_usage_reservation",
  "failed_to_release_x_usage_reservation",
  "ordinary_owned_v2_outcome_unknown"
]);
const REASONS = new Set(['prepare_failed','settle_failed','accounted_failed','native_deadline','native_origin','native_redirect','native_response_bound','native_receipt','native_timeout','provider_http','provider_error']);
const PROVIDERS = new Set(['linkedin','linkedin-pages','meta','twitter','instagram','youtube','tiktok','pinterest','reddit','bluesky','threads','mastodon','instagram_comments','instagram_messages','facebook_comments','facebook_messages','tiktok_comments']);
/** Runtime validation matters: callers and Error properties can be hostile. */
export function operationalLogRecord(level: unknown,event: unknown,fields: unknown = {}): Record<string,string|number> {
  const result: Record<string,string|number> = {level: level === 'warn' ? 'warn' : 'error',event: typeof event==='string' && EVENTS.has(event) ? event : 'operational_failure'};
  if (!fields || typeof fields!=='object') return result;
  try {
    const f=fields as Record<string,unknown>;
    const provider=f.provider, status=f.status, attempt=f.attempt, reason=f.reason;
    if(typeof provider==='string' && PROVIDERS.has(provider)) result.provider=provider;
    if(typeof status==='number' && Number.isInteger(status) && status>=100 && status<=599) result.status=status;
    if(typeof attempt==='number' && Number.isInteger(attempt) && attempt>=1 && attempt<=100) result.attempt=attempt;
    if(typeof reason==='string' && REASONS.has(reason)) result.reason=reason;
  } catch { /* Throwing getters/proxies must not leak or break error handling. */ }
  return result;
}
export function writeOperationalLog(level: unknown,event: unknown,fields?: unknown): void {
  const record=operationalLogRecord(level,event,fields);
  if(record.level==='warn') console.warn(JSON.stringify(record));
  else console.error(JSON.stringify(record));
}
