// Отдельный пуш в GitHub: токен передаётся только через окружение процесса.
import { spawn } from "node:child_process";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
process.chdir(root);
const token = process.env.GITHUB_TOKEN;
if (!token) throw new Error("Не задан GITHUB_TOKEN");

function run(args, env = process.env) {
  return new Promise((done, fail) => {
    const child = spawn("git", args, {
      cwd: root,
      stdio: "inherit",
      env,
      windowsHide: true,
    });
    child.on("error", fail);
    child.on("close", (code) =>
      code === 0 ? done() : fail(new Error(`git ${args[0]} → ${code}`))
    );
  });
}

const status = await new Promise((done, fail) => {
  const child = spawn("git", ["status", "--porcelain"], {
    cwd: root,
    encoding: "utf8",
  });
  let output = "";
  child.stdout.on("data", (chunk) => (output += chunk));
  child.on("error", fail);
  child.on("close", (code) =>
    code === 0 ? done(output.trim()) : fail(new Error("git status"))
  );
});

if (status) {
  await run(["add", "-A"]);
  await run(["commit", "-m", "Supabase Edge Functions cloud bot"]);
}

const basic = Buffer.from(`x-access-token:${token}`).toString("base64");
await run([
  "-c",
  `http.extraheader=Authorization: Basic ${basic}`,
  "push",
  "-u",
  "origin",
  "main",
]);
console.log("Код в https://github.com/JarpticD/engbot_tg");
