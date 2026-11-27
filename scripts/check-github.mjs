const token = process.env.GITHUB_TOKEN;
if (!token) throw new Error("Не задан GITHUB_TOKEN");
const response = await fetch("https://api.github.com/user", {
  headers: {
    Authorization: `Bearer ${token}`,
    "User-Agent": "engbot-deploy",
  },
});
const data = await response.json();
console.log(
  JSON.stringify({
    status: response.status,
    login: data.login,
    scopes: response.headers.get("x-oauth-scopes"),
    message: data.message,
  })
);
