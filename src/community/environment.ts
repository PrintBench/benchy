// Keep conversion separate from validation. The same settings schema validates
// both environment values and deployments migrating from COMMUNITY_CONFIG.
type Values = Record<string, unknown>;
type SettingType = "boolean" | "integer" | "list" | "text" | "asset";
const groups: Record<string, Record<string, SettingType>> = {
  repository: {
    enabled: "boolean",
    owner: "text",
    name: "text",
    branch: "text",
    sync_interval_minutes: "integer",
  },
  scheduling: {
    timezone: "text",
    start_date: "text",
    default_publish_time: "text",
    check_interval_seconds: "integer",
    max_posts_per_day: "integer",
    min_interval_minutes: "integer",
    max_attempts: "integer",
  },
  digest: {
    enabled: "boolean",
    channel: "text",
    day: "text",
    time: "text",
    period_days: "integer",
    skip_empty: "boolean",
    repositories: "list",
    excluded_repositories: "list",
    excluded_authors: "list",
    excluded_labels: "list",
    excluded_events: "list",
  },
  roadmap: {
    enabled: "boolean",
    channel: "text",
    batch_size: "integer",
    backlog_interval_minutes: "integer",
    poll_minutes: "integer",
  },
};
const seriesFields: Record<string, SettingType> = {
  name: "text",
  channel: "text",
  asset: "asset",
  color: "integer",
  emoji: "text",
  footer: "text",
  enabled: "boolean",
  time: "text",
};

function convert(value: string, kind: SettingType) {
  switch (kind) {
    case "boolean":
      if (/^true$/i.test(value)) return true;
      if (/^false$/i.test(value)) return false;
      return value;
    case "integer":
      return /^\d+$/.test(value) ? Number(value) : value;
    case "list":
      return value.toLowerCase() === "none"
        ? []
        : value
            .split(",")
            .map((v) => v.trim())
            .filter(Boolean);
    case "asset":
      return value.toLowerCase() === "none" ? null : value;
    case "text":
      return value;
  }
}

export function communityOverrides(env: NodeJS.ProcessEnv) {
  function fields(prefix: string, types: Record<string, SettingType>) {
    const values: Values = {};
    for (const [field, kind] of Object.entries(types)) {
      const value = env[prefix + field.toUpperCase()]?.trim();
      if (value) values[field] = convert(value, kind);
    }
    return values;
  }
  const root = fields("COMMUNITY_", {
    enabled: "boolean",
    start_paused: "boolean",
    mention_roles: "list",
  });
  const sections: Record<string, Values> = {};
  for (const [name, types] of Object.entries(groups)) {
    const values = fields("COMMUNITY_" + name.toUpperCase() + "_", types);
    if (Object.keys(values).length) sections[name] = values;
  }
  const series: Record<string, Values> = {};
  for (const name of Object.keys(env)) {
    const match = /^COMMUNITY_SERIES_([A-Z0-9][A-Z0-9_]*)_([A-Z]+)$/.exec(name);
    if (
      !match ||
      !env[name]?.trim() ||
      !Object.hasOwn(seriesFields, match[2].toLowerCase())
    )
      continue;
    const id = match[1].toLowerCase().replaceAll("_", "-");
    if (!Object.hasOwn(series, id))
      series[id] = fields("COMMUNITY_SERIES_" + match[1] + "_", seriesFields);
  }
  return { root, sections, series };
}
export type CommunityOverrides = ReturnType<typeof communityOverrides>;
