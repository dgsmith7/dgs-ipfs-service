function required(name, env) {
  if (!env[name]) throw new Error(`Missing required environment variable: ${name}`);
  return env[name];
}

export function portalMongoConfig(env = process.env) {
  const host = required("MONGO_HOST", env);
  if (!/^(?=.{1,253}$)(?:[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?\.)+[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/i.test(host)) {
    throw new Error("MONGO_HOST must be a cluster hostname without a scheme, port, or path");
  }
  const database = env.PORTAL_MONGO_DB || "smittys_portal";
  if (database === (env.MONGO_DB || "dgsc-ipfs") || ["admin", "local", "config"].includes(database)) {
    throw new Error("PORTAL_MONGO_DB must be separate from the pinning and MongoDB system databases");
  }
  return {
    database,
    uri: `mongodb+srv://${host}/admin`,
    options: {
      auth: { username: required("MONGO_USERNAME", env), password: required("MONGO_PASSWORD", env) },
      authSource: env.MONGO_AUTH_SOURCE || "admin",
      tls: true,
      ...(env.MONGO_REPLICA_SET?.trim() ? { replicaSet: env.MONGO_REPLICA_SET.trim() } : {}),
    },
  };
}
