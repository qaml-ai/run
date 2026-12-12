/** Fresh Wrangler bindings for tests with the standard TenantDO and AgentDO migrations. */
export function agentBindings({ lineage = false, buckets = false, codemode = false, singleMigration = false } = {}) {
  const bindings = [
    { name: "TENANT_DO", class_name: "TenantDO" },
    { name: "AGENT_DO", class_name: "AgentDO" },
    { name: "VOICE_CALL_DO", class_name: "VoiceCallDO" },
  ];
  if (lineage) bindings.push({ name: "CAMELFS_LINEAGE_DO", class_name: "CamelfsLineageDO" });
  if (codemode) bindings.push({ name: "CODEMODE_SANDBOX", class_name: "CodemodeSandbox" });

  const classes = bindings.filter(b => b.name !== "CODEMODE_SANDBOX").map(b => b.class_name);
  const migrations = singleMigration
    ? [{ tag: "v1", new_sqlite_classes: classes }]
    : [{ tag: "v1", new_sqlite_classes: classes.slice(0, 2) }, { tag: "v2", new_sqlite_classes: classes.slice(2) }];
  return {
    ...(buckets && { r2_buckets: [
      { binding: "MEDIA_BUCKET", bucket_name: "camelrun-media-v2" },
      { binding: "CAMELFS_BUCKET", bucket_name: "camelrun-camelfs-v2" },
    ] }),
    durable_objects: { bindings },
    migrations: codemode ? [...migrations, { tag: "codemode-sandbox-v1", new_classes: ["CodemodeSandbox"] }] : migrations,
  };
}
