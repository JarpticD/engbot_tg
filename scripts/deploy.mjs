// Полный деплой: Supabase DB + secrets + Edge Functions + pg_cron + Telegram webhook + GitHub.
// Запуск через приватную карточку:
//   node scripts/deploy.mjs
// Секреты читаются из окружения или из .env (не коммитится).

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
process.chdir(root);

function loadEnvFile(path) {
  const result = {};
  if (!existsSync(path)) return result;
  for (const line of readFileSync(path, "utf8").split(/\r?\n/)) {
    const match = /^\s*(?:export\s+)?([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
    if (!match) continue;
    let value = match[2];
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    result[match[1]] = value;
  }
  return result;
}

const fileEnv = loadEnvFile(resolve(root, ".env"));
const env = { ...fileEnv, ...process.env };

function requireValue(name) {
  const value = env[name];
  if (!value) throw new Error(`Не задан ${name}`);
  return value;
}

function run(command, args, options = {}) {
  return new Promise((done, fail) => {
    // npx.cmd на Windows требует shell; git получает аргументы как есть,
    // чтобы сообщение коммита с пробелами не разбивалось на pathspec'ы.
    const useShell =
      options.shell ??
      (process.platform === "win32" && command.toLowerCase().startsWith("npx"));
    const child = spawn(command, args, {
      cwd: root,
      stdio: "inherit",
      shell: useShell,
      env: { ...process.env, ...(options.env ?? {}) },
    });
    child.on("error", fail);
    child.on("close", (code) => {
      if (code === 0) done();
      else fail(new Error(`${command} завершился с кодом ${code}`));
    });
  });
}

const npx = process.platform === "win32" ? "npx.cmd" : "npx";
const supabaseArgs = (...args) => ["--yes", "supabase@latest", ...args];

function configProjectRef() {
  const text = readFileSync(resolve(root, "supabase/config.toml"), "utf8");
  return /project_id\s*=\s*"([^"]+)"/.exec(text)?.[1] ?? "";
}

const suppliedRef = env.SUPABASE_PROJECT_REF ?? "";
const projectRef = /^[a-z0-9]{20}$/.test(suppliedRef)
  ? suppliedRef
  : configProjectRef();
if (!projectRef) throw new Error("Не удалось определить SUPABASE_PROJECT_REF");
if (suppliedRef && suppliedRef !== projectRef) {
  console.log("Переданное значение не похоже на ref — использую project_id из supabase/config.toml.");
}

// CODE_ONLY — только схема, функции и пуш: секреты и вебхук не трогаем,
// поэтому токен бота в этом режиме не нужен. Пустое значение тоже считается
// включённым режимом: карточку секретов часто оставляют незаполненной.
const codeOnlyFlag = env.CODE_ONLY;
const codeOnly =
  codeOnlyFlag !== undefined &&
  !["0", "false", "no"].includes(String(codeOnlyFlag).trim().toLowerCase());

const explicitBotToken =
  env.TELEGRAM_BOT_TOKEN_FRESH ||
  env.TELEGRAM_BOT_TOKEN_NEW ||
  env.TELEGRAM_BOT_TOKEN;
const botToken = explicitBotToken || env.BOT_TOKEN;
if (!codeOnly && !botToken) {
  throw new Error("Не задан TELEGRAM_BOT_TOKEN (или BOT_TOKEN в .env)");
}
if (!codeOnly && !explicitBotToken && env.BOT_TOKEN) {
  console.log("Внимание: используется BOT_TOKEN из локального .env — убедитесь, что он актуален.");
}
const githubToken = requireValue("GITHUB_TOKEN");
requireValue("SUPABASE_ACCESS_TOKEN");

const cronSecret = codeOnly
  ? env.CRON_SECRET ?? ""
  : env.CRON_SECRET || randomBytes(32).toString("hex");
const webhookSecret = codeOnly
  ? env.TELEGRAM_WEBHOOK_SECRET ?? ""
  : env.TELEGRAM_WEBHOOK_SECRET || randomBytes(32).toString("hex");
const supabaseUrl = `https://${projectRef}.supabase.co`;
const functions = [
  "engbot-telegram-webhook",
  "engbot-cron-reminders",
  "engbot-telegram-setup",
];

const secretsFile = resolve(root, ".deploy-secrets.env");
const setupFile = resolve(root, "supabase/setup.local.sql");

try {
  if (!codeOnly) {
    writeFileSync(
      secretsFile,
      [
        `TELEGRAM_BOT_TOKEN=${botToken}`,
        `TELEGRAM_WEBHOOK_SECRET=${webhookSecret}`,
        `CRON_SECRET=${cronSecret}`,
        "",
      ].join("\n"),
      { mode: 0o600 }
    );

    const template = readFileSync(
      resolve(root, "supabase/setup.sql.example"),
      "utf8"
    );
    writeFileSync(
      setupFile,
      template
        .replaceAll("{{SUPABASE_URL}}", supabaseUrl)
        .replaceAll("{{CRON_SECRET}}", cronSecret),
      { mode: 0o600 }
    );
  }

  console.log(">>> 1/6 Применяю схему базы данных");
  await run(npx, supabaseArgs(
    "db", "query", `--remote=${projectRef}`,
    "--file", "supabase/schema.sql", "--yes"
  ));

  if (codeOnly) {
    console.log(">>> 2/6 Пропускаю секреты (CODE_ONLY)");
  } else {
    console.log(">>> 2/6 Записываю секреты Edge Functions");
    await run(npx, supabaseArgs(
      "secrets", "set", `--remote=${projectRef}`,
      "--env-file", ".deploy-secrets.env", "--yes"
    ));
  }

  console.log(">>> 3/6 Деплою Edge Functions");
  await run(npx, supabaseArgs(
    "functions", "deploy", ...functions,
    `--remote=${projectRef}`, "--use-api", "--no-verify-jwt", "--yes"
  ));

  if (codeOnly) {
    console.log(">>> 4/6 Пропускаю pg_cron (CODE_ONLY)");
    console.log(">>> 5/6 Пропускаю проверку вебхука (CODE_ONLY)");
  } else {
    console.log(">>> 4/6 Включаю pg_cron и ставлю вебхук через pg_net");
    await run(npx, supabaseArgs(
      "db", "query", `--remote=${projectRef}`,
      "--file", "supabase/setup.local.sql", "--yes"
    ));

    console.log(">>> 5/6 Проверяю вебхук Telegram");
    let setupData;
    for (let attempt = 1; attempt <= 5; attempt++) {
      const setupResponse = await fetch(
        `${supabaseUrl}/functions/v1/engbot-telegram-setup`,
        { headers: { "x-cron-secret": cronSecret } }
      );
      setupData = await setupResponse.json();
      if (setupData?.ok) break;
      if (attempt === 5) {
        throw new Error(
          `Telegram setup: ${setupData?.description ?? JSON.stringify(setupData)}`
        );
      }
      // Секреты Edge Functions могут несколько секунд не подхватываться.
      await new Promise((done) => setTimeout(done, 3000));
    }
    console.log(`Webhook: ${setupData.result?.url ?? "поставлен"}`);
  }

  console.log(">>> 6/6 Пушу в GitHub");
  const status = await new Promise((done, fail) => {
    const child = spawn("git", ["status", "--porcelain"], { cwd: root, encoding: "utf8" });
    let output = "";
    child.stdout.on("data", (chunk) => (output += chunk));
    child.on("error", fail);
    child.on("close", (code) => (code === 0 ? done(output.trim()) : fail(new Error("git status"))));
  });
  if (status) {
    await run("git", ["add", "-A"]);
    await run("git", ["commit", "-m", "Supabase Edge Functions cloud bot"]);
  }
  // Токен передаётся только как аргумент http.extraheader текущего процесса:
  // в .git/config он не попадает.
  const basic = Buffer.from(`x-access-token:${githubToken}`).toString("base64");
  await run("git", [
    "-c",
    `http.extraheader=Authorization: Basic ${basic}`,
    "push",
    "-u",
    "origin",
    "main",
  ]);

  console.log(
    codeOnly
      ? "Готово. Секреты и вебхук не менялись (CODE_ONLY)."
      : "Готово. Секреты CRON_SECRET и TELEGRAM_WEBHOOK_SECRET сохранены в supabase/setup.local.sql (не в git)."
  );
} finally {
  if (existsSync(secretsFile)) unlinkSync(secretsFile);
  // setup.local.sql оставляем: он содержит CRON_SECRET для повторного вызова
  // вебхука и файл уже в .gitignore.
}
