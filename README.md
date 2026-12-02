# Common Room — one public chatroom

A minimal group chat. One room, no accounts, no private chats.

**How it works for visitors**
1. They open your link.
2. They pick any username (2–20 characters) and enter.
3. They see how many people are online, and their usernames.
4. Everyone sees every message. Links become clickable. They can attach photos, videos, audio and documents up to 25 MB.
5. They can also reply to a message, react with an emoji, see when someone is typing, and delete their own messages. There is a dark / light switch, and it works on PC and phone.

**How it works behind the scenes**
- The website itself is hosted on Cloudflare Workers (a `.workers.dev` link).
- One Cloudflare Durable Object keeps the room live: who is online, and the message history. It stores up to 1,000 messages and sends the last 100 to anyone who joins, so history stays — it is not deleted after 24 hours.
- Photos and files are stored in the Durable Object itself — no R2 bucket, and no payment method needed. Total media storage is capped at about 900 MB.

Use the email **redhouse89q@gmail.com** for the accounts below.

---

## Step 1 — Create a free Cloudflare account

Muse cannot create or verify this account for you, because Cloudflare sends a verification code to your email and asks you to choose your own password. Only you can do that part.

1. Go to <https://dash.cloudflare.com/sign-up>
2. Sign up with **redhouse89q@gmail.com** and a password you choose.
3. Open the verification email Cloudflare sends you and click the link.
4. Sign in. You do not need to add a website or a domain — the free plan is enough.

## Step 2 — Create a free GitHub account

1. Go to <https://github.com/signup>
2. Sign up with **redhouse89q@gmail.com** and a password you choose.
3. Verify your email when GitHub asks.

## Step 3 — Put this code on GitHub

1. On GitHub, click **+ → New repository**. Name it `chat-room`, leave it Public, and click **Create repository**.
2. On your own computer, open a terminal in this folder and run:

```bash
git init
git add .
git commit -m "Common Room chat"
git branch -M main
git remote add origin https://github.com/<your-github-username>/chat-room.git
git push -u origin main
```

Replace `<your-github-username>` with your GitHub username. GitHub will ask you to sign in the first time.

## Step 4 — Deploy (the easy way, from your computer)

You need Node.js installed once. Download it from <https://nodejs.org> (the LTS version) if you do not have it.

In a terminal, in this folder:

```bash
npm install
npx wrangler login
npx wrangler deploy
```

- `npx wrangler login` opens Cloudflare in your browser — click **Allow** so Wrangler can deploy for you.
- `npx wrangler deploy` uploads the site. When it finishes it prints a link like:

```
https://chat-room.<your-subdomain>.workers.dev
```

That link is your live chat. Share it with anyone — that is the whole app.

To update it later, change the code, push to GitHub, and run `npx wrangler deploy` again.

## Step 5 — Deploy automatically from GitHub (optional)

If you would rather have GitHub deploy it every time you push, instead of running the command above:

1. In Cloudflare, go to **My Profile → API Tokens → Create Token → Create Custom Token**.
   Give it **Account: Workers Scripts: Edit**, **Account: Workers KV Storage: Edit** (if shown), **Account: Cloudflare Workers: Edit**, and **User: User Details: Read**. Copy the token.
2. In Cloudflare, go to **Account Home** — your **Account ID** is shown on the right-hand side. Copy it.
3. In GitHub, open your `chat-room` repository → **Settings → Secrets and variables → Actions → New repository secret**, and add:
   - `CLOUDFLARE_API_TOKEN` = the token from step 1
   - `CLOUDFLARE_ACCOUNT_ID` = the Account ID from step 2
4. Now every push to `main` runs `.github/workflows/deploy.yml` and deploys the site.

## Step 6 — Changing the name or link

- The site name is in `wrangler.toml` (`name = "chat-room"`) and in `package.json`. Change both to the same new name, then deploy again, and the link becomes `https://<new-name>.<your-subdomain>.workers.dev`.
- Your `<your-subdomain>` is chosen in the Cloudflare dashboard under **Workers & Pages → Settings → Change** (your workers.dev subdomain). You can also add your own domain there later if you buy one.
- The name people see at the top of the chat is in `public/index.html` (`<title>` and the brand name) — change it there if you rename the room.

## Cloudflare Pages instead of Workers (alternative)

This project is built for Workers first, because the Durable Object (the live room and the media files) lives there. A Pages-only site cannot run the live room by itself.

If you prefer Pages for the frontend, you can still do it: deploy this same Worker, then in Cloudflare create a Pages project from the same GitHub repo and set its build output to `public` — but the chat will still talk to the Worker at its `.workers.dev` address for `/ws`, `/api/upload` and `/media/*`. For a first deployment, stick with Step 4 above.

## Limits to know about

- **File size:** 25 MB per file. Bigger files are rejected with a clear message.
- **Total media storage:** about 900 MB for all files together. When it is full, new uploads are rejected until older files are deleted (deleting a message deletes its file too).
- **Message history:** the last 1,000 messages are stored in the Durable Object, and the last 100 are sent to each person who joins. Old system messages ("X joined") count towards that 1,000.
- **Free tier:** Cloudflare's free plan covers a small chat comfortably — Workers requests and Durable Object requests are generous at this size. No payment method is needed: there is no R2 bucket to activate, so nothing can charge you.
- **No moderation tools yet:** anyone with the link can join with any free username. There is no admin panel, no banning, and no password. If you need that later, say so and it can be added.
- **Usernames:** they only have to be unique while that person is online. Two people cannot be online at the same time with the same name (ignoring upper/lower case).
