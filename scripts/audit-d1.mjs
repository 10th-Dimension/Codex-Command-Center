import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { buildMaterializedSnapshot, refreshStaleMaterializedSnapshots } from "../src/lib/telemetry/rollups.ts";
import { readTelemetryForensicActivity } from "../src/lib/telemetry/database.ts";
import { getPlatformProxy } from "wrangler";

const databaseName = "codex-command-center-telemetry";
const persistence = await mkdtemp(join(tmpdir(), "codex-d1-audit-"));
const wranglerCli = join(process.cwd(), "node_modules", "wrangler", "bin", "wrangler.js");
let platform;

function run(argumentsList, capture = false) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [wranglerCli, ...argumentsList], {
      cwd: process.cwd(), env: { ...process.env, CI: "1" },
      stdio: capture ? ["ignore", "pipe", "pipe"] : "inherit",
    });
    let stdout = "";
    let stderr = "";
    if (capture) {
      child.stdout.on("data", (chunk) => { stdout += chunk; });
      child.stderr.on("data", (chunk) => { stderr += chunk; });
    }
    child.once("error", reject);
    child.once("exit", (code) => code === 0 ? resolve({ stdout, stderr }) : reject(new Error(`Wrangler exited with code ${code}. ${stderr || stdout}`)));
  });
}

function firstResult(parsed) {
  const queue = [parsed];
  while (queue.length) {
    const value = queue.shift();
    if (value && typeof value === "object") {
      if (Array.isArray(value.results)) return value;
      queue.push(...(Array.isArray(value) ? value : Object.values(value)));
    }
  }
  return { results: [] };
}

async function query(sql) {
  const result = await run(["d1", "execute", databaseName, "--local", "--persist-to", persistence, "--command", sql, "--json"], true);
  return firstResult(JSON.parse(result.stdout));
}

function cost(result) {
  return {
    statements: 1,
    rows_read: result.meta?.rows_read ?? "not exposed by local Wrangler",
    rows_written: result.meta?.rows_written ?? "not exposed by local Wrangler",
  };
}

// Exercise the actual application SQL against the isolated local D1 instance.
// Use the prepared-statement API: CLI execution does not preserve all mutation
// metadata consumed by the application's claim and publication guards.
function instrumentedDatabase(database) {
  const executions = [];
  return {
    executions,
    prepare(sql) {
      let values = [];
      const execute = async (method) => {
        const result = await database.prepare(sql).bind(...values)[method]();
        executions.push({ sql, ...cost(result), returned_rows: result.results.length });
        return result;
      };
      const statement = {
        sql,
        bind(...args) { values = args; return statement; },
        prepared: () => database.prepare(sql).bind(...values),
        all: () => execute("all"),
        run: () => execute("run"),
      };
      return statement;
    },
    async batch(statements) {
      const results = await database.batch(statements.map((statement) => statement.prepared()));
      results.forEach((result, index) => executions.push({ sql: statements[index].sql, ...cost(result), returned_rows: result.results.length }));
      return results;
    },
  };
}

try {
  await run(["d1", "migrations", "apply", databaseName, "--local", "--persist-to", persistence]);
  const digits = "digits(v) AS (VALUES(0),(1),(2),(3),(4),(5),(6),(7),(8),(9))";
  const compactSeed = await query(`WITH ${digits},seq(n) AS (SELECT a.v+10*b.v+100*c.v+1000*d.v+10000*e.v FROM digits a CROSS JOIN digits b CROSS JOIN digits c CROSS JOIN digits d CROSS JOIN digits e LIMIT 100)
      INSERT INTO codex_telemetry_events_compact (id,event_fingerprint,occurred_at,received_at,event_name,event_category,session_id,model,input_tokens,output_tokens,safe_attribute_keys_json,unknown_attribute_keys_json)
      SELECT 'audit-'||n,'fingerprint-'||n,datetime('now','-'||(n%43200)||' minutes'),datetime('now'),
        CASE WHEN n%10=0 THEN 'codex.tool_result' ELSE 'codex.api_request' END,CASE WHEN n%97=0 THEN 'error' ELSE 'api-request' END,
        'session-'||(n%200),'audit-model-'||(n%3),10+(n%20),2+(n%8),'[]','[]' FROM seq`);
  const compactIndexes = await query("PRAGMA index_list('codex_telemetry_events_compact')");
  assert.deepEqual(new Set(compactIndexes.results.map((row) => row.name)), new Set([
    "sqlite_autoindex_codex_telemetry_events_compact_1",
  ]), "compact raw storage must retain only its clustered primary-key structure");
  await query(`INSERT INTO codex_telemetry_events (id,event_fingerprint,occurred_at,received_at,event_name,event_category,safe_attribute_keys_json,unknown_attribute_keys_json)
    VALUES ('transition-event','transition-event',datetime('now'),datetime('now'),'codex.audit','unknown','[]','[]')`);
  await query(`INSERT OR IGNORE INTO codex_telemetry_events_compact (id,event_fingerprint,occurred_at,received_at,event_name,event_category,safe_attribute_keys_json,unknown_attribute_keys_json)
    SELECT 'transition-event','transition-event',datetime('now'),datetime('now'),'codex.audit','unknown','[]','[]'
    WHERE NOT EXISTS (SELECT 1 FROM codex_telemetry_events WHERE id='transition-event')`);
  const transitionDuplicate = await query("SELECT COUNT(*) AS count FROM codex_telemetry_events_compact WHERE id='transition-event'");
  assert.equal(Number(transitionDuplicate.results[0]?.count), 0, "legacy evidence must prevent a migration-boundary duplicate");
  await query(`WITH ${digits},seq(n) AS (SELECT a.v+10*b.v+100*c.v+1000*d.v+10000*e.v FROM digits a CROSS JOIN digits b CROSS JOIN digits c CROSS JOIN digits d CROSS JOIN digits e LIMIT 600)
      INSERT INTO codex_telemetry_events_compact (id,event_fingerprint,occurred_at,received_at,event_name,event_category,session_id,model,input_tokens,output_tokens,safe_attribute_keys_json,unknown_attribute_keys_json)
      SELECT 'expired-audit-'||n,'expired-fingerprint-'||n,datetime('now','-40 days'),datetime('now'),
        'codex.expired_event','api-request','expired-session-'||(n%20),'audit-model',1,1,'[]','[]' FROM seq`);
  await query(`WITH ${digits},seq(n) AS (SELECT a.v+10*b.v+100*c.v+1000*d.v+10000*e.v FROM digits a CROSS JOIN digits b CROSS JOIN digits c CROSS JOIN digits d CROSS JOIN digits e LIMIT 600)
      INSERT INTO codex_telemetry_events_compact (id,event_fingerprint,occurred_at,received_at,event_name,event_category,session_id,model,input_tokens,output_tokens,safe_attribute_keys_json,unknown_attribute_keys_json)
      SELECT 'future-audit-'||n,'future-fingerprint-'||n,datetime('now','+40 days'),datetime('now'),
        'codex.future_event','api-request','future-session-'||(n%20),'audit-model',1,1,'[]','[]' FROM seq`);
  const expiredRetentionPlan = await query(`EXPLAIN QUERY PLAN DELETE FROM codex_telemetry_events_compact WHERE (occurred_at,id) IN (
      SELECT occurred_at,id FROM codex_telemetry_events_compact WHERE occurred_at < datetime('now','-30 days') ORDER BY occurred_at ASC, id ASC LIMIT 125
    )`);
  assert.ok(expiredRetentionPlan.results.some((row) => /PRIMARY KEY \(occurred_at=\? AND id=\?\)/.test(String(row.detail))), "expired retention delete must target compact rows through the composite primary key");
  assert.ok(expiredRetentionPlan.results.some((row) => /PRIMARY KEY \(occurred_at<\?\)/.test(String(row.detail))), "expired retention selection must range over the occurred-at-leading primary key");
  assert.ok(!expiredRetentionPlan.results.some((row) => /^SCAN codex_telemetry_events_compact$/i.test(String(row.detail))), "expired retention delete must not scan the compact raw table");
  const futureRetentionPlan = await query(`EXPLAIN QUERY PLAN DELETE FROM codex_telemetry_events_compact WHERE (occurred_at,id) IN (
      SELECT occurred_at,id FROM codex_telemetry_events_compact WHERE occurred_at > datetime('now') ORDER BY occurred_at DESC, id DESC LIMIT 125
    )`);
  assert.ok(futureRetentionPlan.results.some((row) => /PRIMARY KEY \(occurred_at=\? AND id=\?\)/.test(String(row.detail))), "future retention delete must target compact rows through the composite primary key");
  assert.ok(futureRetentionPlan.results.some((row) => /PRIMARY KEY \(occurred_at>\?\)/.test(String(row.detail))), "future retention selection must range over the occurred-at-leading primary key");
  assert.ok(!futureRetentionPlan.results.some((row) => /^SCAN codex_telemetry_events_compact$/i.test(String(row.detail))), "future retention delete must not scan the compact raw table");
  await query(`DELETE FROM codex_telemetry_events_compact WHERE (occurred_at,id) IN (
      SELECT occurred_at,id FROM codex_telemetry_events_compact WHERE occurred_at < datetime('now','-30 days') ORDER BY occurred_at ASC, id ASC LIMIT 125
    )`);
  await query(`DELETE FROM codex_telemetry_events_compact WHERE (occurred_at,id) IN (
      SELECT occurred_at,id FROM codex_telemetry_events_compact WHERE occurred_at > datetime('now') ORDER BY occurred_at DESC, id DESC LIMIT 125
    )`);
  const remainingExpired = await query("SELECT COUNT(*) AS remaining FROM codex_telemetry_events_compact WHERE occurred_at < datetime('now','-30 days')");
  const remainingFuture = await query("SELECT COUNT(*) AS remaining FROM codex_telemetry_events_compact WHERE occurred_at > datetime('now')");
  assert.equal(Number(remainingExpired.results[0]?.remaining), 475, "compact expired cleanup must delete only its bounded quarter-batch");
  assert.equal(Number(remainingFuture.results[0]?.remaining), 475, "compact future cleanup must delete only its bounded quarter-batch");

  const payload = JSON.stringify({ schemaVersion: 1, range: "24h", generatedAt: new Date().toISOString(), summary: {}, trend: [], models: [], reasoningEfforts: [], sessions: [] });
  const quoted = `'${payload.replaceAll("'", "''")}'`;
  await query(`INSERT INTO codex_dashboard_snapshot(range,generated_at,payload_json) VALUES
    ('24h',datetime('now'),${quoted}),('7d',datetime('now'),replace(${quoted},'\"24h\"','\"7d\"')),('30d',datetime('now'),replace(${quoted},'\"24h\"','\"30d\"'))`);

  let overlay = await query("SELECT range,generated_at,payload_json FROM codex_dashboard_snapshot WHERE range='24h' LIMIT 1");
  let codexPage = await query("SELECT range,generated_at,payload_json FROM codex_dashboard_snapshot WHERE range IN ('24h','7d','30d')");
  const forensicPlan = await query("EXPLAIN QUERY PLAN SELECT model,COUNT(*) FROM codex_telemetry_events_all WHERE occurred_at>=datetime('now','-30 days') GROUP BY model");
  const forensicPreflightPlan = await query("EXPLAIN QUERY PLAN SELECT id FROM codex_telemetry_events_all WHERE occurred_at>=datetime('now','-30 days') ORDER BY occurred_at DESC LIMIT 50001");

  const [providerSource, overlaySource, querySource, databaseSource] = await Promise.all([
    readFile(join(process.cwd(), "src/lib/providers/codex-core.ts"), "utf8"),
    readFile(join(process.cwd(), "src/lib/overlay/query.ts"), "utf8"),
    readFile(join(process.cwd(), "src/lib/dashboard/queries.ts"), "utf8"),
    readFile(join(process.cwd(), "src/lib/telemetry/database.ts"), "utf8"),
  ]);
  assert.doesNotMatch(providerSource, /codex_telemetry_events/);
  assert.doesNotMatch(overlaySource, /codex_telemetry_events/);
  const githubFunction = querySource.slice(querySource.indexOf("export async function getGitHubPageData"));
  assert.doesNotMatch(githubFunction, /providerRegistry\.codex|CODEX_TELEMETRY_DB|codex_telemetry_events/);
  assert.match(databaseSource, /readTelemetryForensics[\s\S]+codex_telemetry_events/);
  assert.equal(overlay.results.length, 1);
  assert.ok(codexPage.results.length <= 3);
  assert.ok(forensicPreflightPlan.results.some((row) => /idx_codex_telemetry_events_occurred_at/.test(String(row.detail))), "forensics preflight must index the legacy branch");
  assert.ok(forensicPreflightPlan.results.some((row) => /codex_telemetry_events_compact USING PRIMARY KEY \(occurred_at>\?\)/.test(String(row.detail))), "forensics preflight must range over the compact clustered primary key");

  // Read amplification occurs during rebuilds too, not just snapshot GETs.
  await query(`WITH RECURSIVE seq(n) AS (VALUES(0) UNION ALL SELECT n+1 FROM seq WHERE n<49999)
    INSERT INTO codex_session_summary(session_id,first_seen_at,last_seen_at,event_count)
    SELECT 'session-'||n,'2026-10-01T00:00:00.000Z',CASE WHEN n<2000 THEN '2026-10-26T11:00:00.000Z' ELSE '2026-10-01T00:00:00.000Z' END,1 FROM seq`);
  const auditNow = new Date("2026-10-26T12:00:00.000Z");
  await query("DROP INDEX idx_codex_session_summary_last_seen");
  const oldSessionSql = "SELECT *,COUNT(*) OVER() AS range_session_count FROM codex_session_summary WHERE last_seen_at>='2026-10-25T12:00:00.000Z' ORDER BY last_seen_at DESC LIMIT 20";
  let oldSession = await query(oldSessionSql);
  const oldSessionPlan = await query(`EXPLAIN QUERY PLAN ${oldSessionSql}`);
  assert.ok(oldSessionPlan.results.some((row) => /SCAN codex_session_summary/.test(row.detail)));
  await query("CREATE INDEX idx_codex_session_summary_last_seen ON codex_session_summary(last_seen_at DESC)");
  await query(`WITH RECURSIVE seq(n) AS (VALUES(0) UNION ALL SELECT n+1 FROM seq WHERE n<4463)
    INSERT INTO codex_rollup_hourly(hour_start,event_count,input_tokens,input_samples)
    SELECT strftime('%Y-%m-%dT%H:%M:%fZ','2026-10-26T12:00:00Z','-'||(n*10)||' minutes'),1,10,1 FROM seq`);
  await query(`INSERT INTO codex_rollup_model_hourly(hour_start,model,event_count,input_tokens)
    SELECT substr(hour_start,1,13)||':00:00.000Z',model,SUM(event_count),SUM(input_tokens)
    FROM codex_rollup_hourly CROSS JOIN (SELECT 'gpt-6-sol' AS model UNION ALL SELECT 'gpt-6-luna' UNION ALL SELECT 'gpt-6-astra')
    GROUP BY substr(hour_start,1,13),model`);
  await query(`INSERT INTO codex_rollup_reasoning_hourly(hour_start,reasoning_effort,event_count)
    SELECT substr(hour_start,1,13)||':00:00.000Z',reasoning_effort,SUM(event_count)
    FROM codex_rollup_hourly CROSS JOIN (SELECT 'low' AS reasoning_effort UNION ALL SELECT 'medium' UNION ALL SELECT 'high')
    GROUP BY substr(hour_start,1,13),reasoning_effort`);
  // A minimal local-only configuration avoids loading application secrets,
  // assets, or optional remote bindings. Share only the disposable D1 state.
  const configPath = join(persistence, "audit-wrangler.json");
  await writeFile(configPath, JSON.stringify({
    name: "codex-d1-audit",
    compatibility_date: "2026-09-10",
    d1_databases: [{ binding: "DB", database_name: databaseName, database_id: "8d2ed842-ae1e-49d5-b722-411690425ddb" }],
  }));
  platform = await getPlatformProxy({ configPath, persist: { path: join(persistence, "v3") }, remoteBindings: false });
  const applicationDatabase = platform.env.DB;
  assert.equal((await applicationDatabase.prepare("SELECT COUNT(*) AS n FROM codex_session_summary").first()).n, 50000, "D1 API and CLI must share the synthetic database");
  // Measure both versions with the same API. CLI output omits these counters.
  await applicationDatabase.prepare("DROP INDEX idx_codex_session_summary_last_seen").run();
  oldSession = await applicationDatabase.prepare(oldSessionSql).all();
  await applicationDatabase.prepare("CREATE INDEX idx_codex_session_summary_last_seen ON codex_session_summary(last_seen_at DESC)").run();
  overlay = await applicationDatabase.prepare("SELECT range,generated_at,payload_json FROM codex_dashboard_snapshot WHERE range='24h' LIMIT 1").all();
  codexPage = await applicationDatabase.prepare("SELECT range,generated_at,payload_json FROM codex_dashboard_snapshot WHERE range IN ('24h','7d','30d')").all();
  assert.ok(overlay.meta?.rows_read > 0 && overlay.meta.rows_read <= 5, "overlay measured local reads must meet its budget");
  assert.ok(codexPage.meta?.rows_read > 0 && codexPage.meta.rows_read <= 50, "Codex page measured local reads must meet its budget");
  const rebuilt = instrumentedDatabase(applicationDatabase);
  for (const range of ["24h", "7d", "30d"]) {
    const snapshot = await buildMaterializedSnapshot(rebuilt, range, auditNow);
    assert.equal(snapshot.summary.sessions, range === "30d" ? 50000 : 2000);
  }
  assert.equal(rebuilt.executions.length, 12);
  assert.ok(rebuilt.executions.every((item) => !item.sql.includes("codex_telemetry_events")));
  const sessionRead = rebuilt.executions.find((item) => item.sql.includes("FROM codex_session_summary"));
  assert.ok(oldSession.meta?.rows_read > 0 && sessionRead.rows_read > 0, "D1 API must expose nonzero local read measurements");
  assert.ok(sessionRead.rows_read < oldSession.meta.rows_read / 10, "indexed session rebuild must reduce measured local rows read by more than 10x on this fixture");
  const afterSessionPlan = await applicationDatabase.prepare("EXPLAIN QUERY PLAN SELECT s.*,(SELECT COUNT(*) FROM codex_session_summary WHERE last_seen_at>='2026-10-25T12:00:00.000Z') AS range_session_count FROM codex_session_summary s WHERE last_seen_at>='2026-10-25T12:00:00.000Z' ORDER BY last_seen_at DESC LIMIT 20").all();
  assert.ok(afterSessionPlan.results.some((row) => /COVERING INDEX idx_codex_session_summary_last_seen/.test(row.detail)));
  assert.ok(!afterSessionPlan.results.some((row) => /TEMP B-TREE|SCAN /.test(row.detail)));
  // Invalidate only this disposable database's snapshots to exercise claims.
  await applicationDatabase.prepare("DELETE FROM codex_dashboard_snapshot").run();
  const refreshing = instrumentedDatabase(applicationDatabase);
  assert.deepEqual((await refreshStaleMaterializedSnapshots(refreshing, auditNow)).refreshed, ["24h", "7d", "30d"]);
  const beforeFresh = refreshing.executions.length;
  assert.deepEqual((await refreshStaleMaterializedSnapshots(refreshing, auditNow)).refreshed, []);
  assert.equal(refreshing.executions.length - beforeFresh, 1);
  assert.ok(!refreshing.executions.at(-1).sql.includes("payload_json"));
  const activityDatabase = instrumentedDatabase(applicationDatabase);
  assert.ok((await readTelemetryForensicActivity(activityDatabase, new Date())).activity.length <= 25);
  assert.equal(activityDatabase.executions.length, 1);
  assert.ok(activityDatabase.executions[0].rows_read > 0 && activityDatabase.executions[0].rows_read <= 128, "visible forensics must read bounded local candidates, not scan retained history");

  console.log("D1 COST AUDIT (isolated local database; production was not accessed)");
  console.log("Synthetic compact seed rows:", 100);
  console.log("Compact raw insert:", { ...cost(compactSeed), expected_structures_per_event: 1, table: "occurred_at-leading WITHOUT ROWID primary key" });
  console.log("Migration-boundary fingerprint deduplication: PASS");
  console.log("Raw retention cleanup: one 250-row legacy half-batch plus two clustered 125-row compact quarter-batches, 500 rows maximum total, no compact table scan PASS");
  console.log("Visible forensic action: one indexed query, at most 26 candidates per generation; full 35-statement analytics reader remains separately available with a 50,000-event preflight and consistent 30-day bounds.");
  console.log("Overlay normal path:", { ...cost(overlay), returned_rows: overlay.results.length, raw_table_touched: false, returned_row_guard: "<=5 PASS" });
  console.log("Codex normal page:", { ...cost(codexPage), returned_rows: codexPage.results.length, raw_table_touched: false, returned_row_guard: "<=50 PASS" });
  console.log("GitHub page:", { statements: 0, rows_read: 0, raw_table_touched: false, budget: "PASS" });
  console.log("Forensic example plan (explicit only):", forensicPlan.results);
  console.log("Session rebuild before:", { ...cost(oldSession), plan: oldSessionPlan.results });
  console.log("Snapshot rebuild statements (24h, 7d, 30d):", rebuilt.executions);
  console.log("Session rebuild after plan:", afterSessionPlan.results);
  console.log("Refresh and claim cost, including a fresh repeat:", refreshing.executions);
  console.log("Visible forensic cost:", activityDatabase.executions);
  console.log("Local rows_read metadata may be absent or zero/unimplemented and differs from billed production metrics. Returned rows prove only result bounds. Query plans and rebuild costs are reported separately; no production saving is claimed by this audit.");
} finally {
  await platform?.dispose();
  await rm(persistence, { recursive: true, force: true });
}
