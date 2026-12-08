// Pages of the remote-access gateway: sign-in, home, and the quick chat (a Gemini-like chat without a project:
// text, photos, files). The chat keeps its history on the device only (IndexedDB); the PC stores nothing of it.
// Scripts are separate files (CSP script-src 'self'); no backticks or "${" inside them: they live in TS strings.

const STYLE = String.raw`
:root{--bg:#131316;--bg2:#1c1c21;--fg:#e9e9ec;--muted:#9b9ba5;--line:#2d2d34;--accent:#5b8cff;--accent2:#3d6ef0;--err:#ff6b6b;--user:#23304d;--code:#0d0d10}
@media (prefers-color-scheme: light){:root{--bg:#f7f7f8;--bg2:#ffffff;--fg:#17171a;--muted:#5f5f69;--line:#dcdce2;--accent:#2563eb;--accent2:#1d4ed8;--err:#c62828;--user:#e3ebff;--code:#f1f1f4}}
*{box-sizing:border-box}html,body{height:100%}
body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;-webkit-text-size-adjust:100%}
a{color:var(--accent)}button{font:inherit;color:inherit;cursor:pointer}
input,textarea,select{font:inherit;color:var(--fg)}
`

export const LOGIN_HTML = (msg: string) => `<!doctype html><html lang="ru"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="dark light">
<meta name="robots" content="noindex,nofollow"><link rel="manifest" href="/__afk/manifest.webmanifest" crossorigin="use-credentials"><link rel="icon" href="/__afk/icon.svg">
<title>AFKLLM — вход</title><style>${STYLE}
body{min-height:100vh;display:grid;place-items:center;padding:16px}
form{width:100%;max-width:340px;display:grid;gap:12px}h1{font-size:22px;margin:0 0 4px;display:flex;gap:10px;align-items:center}
h1 img{width:32px;height:32px}
label{display:grid;gap:6px;font-size:14px;color:var(--muted)}
input{padding:12px;border-radius:10px;border:1px solid var(--line);background:var(--bg2)}
input:focus{outline:2px solid var(--accent);outline-offset:1px}
button{padding:12px;border-radius:10px;border:0;background:var(--accent);color:#fff;font-weight:600}
.err{color:var(--err);font-size:14px;min-height:1.4em;margin:0}</style></head><body>
<form method="post" action="/__afk/login"><h1><img src="/__afk/icon.svg" alt="">AFKLLM</h1>
<label>Логин<input name="login" autocomplete="username" autocapitalize="none" spellcheck="false" required autofocus></label>
<label>Пароль<input name="password" type="password" autocomplete="current-password" required></label>
<label>Код из приложения<input name="code" inputmode="numeric" pattern="[0-9 ]{6,7}" autocomplete="one-time-code" required></label>
<button>Войти</button><p class="err">${msg}</p></form></body></html>`

export const ICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="#000"/><path d="M12.4 50.5h5.9L32 23.6l5.5 10.8H43L32 13.3z" fill="#2ac6be"/><path d="M28.3 50.5h23.3l-2.8-5.5H33.6V31.6L32 28.4l-3.7 6.6z" fill="#2ac6be"/></svg>`

export const MANIFEST = JSON.stringify({
  name: 'AFKLLM', short_name: 'AFKLLM', start_url: '/', scope: '/', display: 'standalone',
  background_color: '#131316', theme_color: '#131316', lang: 'ru',
  icons: [{ src: '/__afk/icon.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any' }],
})
