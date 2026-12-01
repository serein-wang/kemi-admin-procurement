import Fastify from "fastify";
import { loadAppEnv, loadDotEnv } from "./config.js";
import { registerAdminProcurement } from "./module.js";
import { createKemiOidcClient } from "./oidc/client.js";
import { mergeThresholds, readSettingsFile, writeSettingsFile } from "./store/settings-file.js";

loadDotEnv();
const env = loadAppEnv();
// 设置管理员保存过的值优先于 .env；文件不存在就只用 .env。
const thresholds = mergeThresholds(env.thresholds, readSettingsFile(env.settingsPath));

const app = Fastify({ logger: true, disableRequestLogging: true });
await registerAdminProcurement(app, {
  thresholds,
  persistThresholds: (config) => writeSettingsFile(env.settingsPath, config),
  prepayPolicy: env.prepayPolicy,
  oidc: createKemiOidcClient(env.oidc),
  allowDevLogin: env.allowDevLogin,
  seedDemoUsers: env.seedDemoUsers,
  sessionSecret: env.sessionSecret,
  routePrefix: "",
});

await app.listen({ port: env.port, host: env.host });
app.log.info({ port: env.port, host: env.host, devLogin: env.allowDevLogin }, "admin-procurement listening");
